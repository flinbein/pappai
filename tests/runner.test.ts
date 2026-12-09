import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ProcessInstance, type ProcessConfiguration } from '../src/process-instance.ts';
import { ProcessRunner, type Sandbox } from '../src/runner.ts';
import { spawnAppCommand } from '../src/sandbox.ts';

const appId='runner-test';
const bwrap={skip:process.env.PAPPAI_TEST_BWRAP !== '1',timeout:10000};
const sandbox={read:[],write:[],network:false};
const input={id:'call-1',from:'caller',method:'probe',data:{}};

function configuration(command: string, args: string[] = [], cwd = '/'): ProcessConfiguration {
  const settings={cwd,features:{probe:{type:'method'}},triggers:[{
    method:'probe',run:{command,args},response:{stdout:'json' as const},
  }]};
  return {settings,options:{}};
}

function direct(t: TestContext, config: ProcessConfiguration, policy: Sandbox = sandbox, spawn?: typeof spawnAppCommand) {
  const instance=new ProcessInstance(appId,config,policy,spawn);
  t.after(()=>instance.close());
  return instance;
}

function startHost(t: TestContext) {
  const runner=new ProcessRunner();
  t.after(()=>runner.close());
  const ready=once(runner,'runnerReady').then(([contract])=>contract);
  const request=(operation:string,data={},signal?:AbortSignal)=>
    runner.adminCall('@instance.'+operation,{appId,...data},signal,5000);
  return {runner,ready,request};
}

test('the runner host advertises INSTANCE and serves a snapshot for a configured APP', {timeout:10000}, async t=>{
  const {request,ready}=startHost(t);
  const contract=await ready;
  assert.equal(contract.appInstances,true);
  assert.ok(contract.runConfigurationSchema.properties.settings);

  const config={settings:{cwd:'/',queue:{slots:3}},options:{}};
  await assert.rejects(request('state'),/unknown process APP instance/i);
  assert.deepEqual(await request('configure',{instanceId:'test-instance',configuration:config,sandbox}),{resume:true});
  await request('resume');
  assert.deepEqual(await request('state'),{
    active:0,slots:{busy:0,limit:3},queue:{pending:0,limit:100},restarting:false,
  });
  await request('stop');
  await assert.rejects(request('state'),/unknown process APP instance/i);
});

test('loss of the common host is reported once and future IPC calls fail', {timeout:10000}, async t=>{
  const {runner,ready,request}=startHost(t);
  await ready;
  let received=0;
  runner.on('lost',()=>received++);
  const loss=once(runner,'lost');
  process.kill(runner.pid!,'SIGKILL');
  assert.match((await loss)[0],/runner/i);
  await assert.rejects(request('state'),/runner unavailable/i);
  await runner.close();
  assert.equal(received,1);
});

test('the INSTANCE executes Pattern input and returns one JSON result', bwrap, async t=>{
  const config=configuration(process.execPath,['-e',
    'process.stdout.write(JSON.stringify(JSON.parse(require("node:fs").readFileSync(0,"utf8")).text.trim()));']);
  config.settings.triggers![0].input={stdin:{from:'parameters',select:'/input'}};
  const instance=direct(t,config);
  assert.equal(await instance.call({...input,data:{text:'  Привет  '}},Date.now()+5000),'Привет');
});

test('an unrelated Process RPC reply cannot complete an assigned call', bwrap, async t=>{
  const {runner,ready,request}=startHost(t);
  await ready;
  runner.on('instanceExecutor',({id})=>{
    runner.profileSend({type:'instanceExecutorReply',id,result:{sandbox}});
  });
  const script=[
    'const channel=require("node:net").createConnection(process.env.PAPPAI_PROCESS_SOCKET);',
    'const lines=require("node:readline").createInterface({input:channel});',
    'lines.once("line",()=>channel.end(JSON.stringify({id:"unrelated",result:"wrong"})+"\\n"));',
  ].join('\n');
  const config=configuration(process.execPath,['-e',script]);
  config.settings.triggers![0].input={rpc:true};
  config.settings.triggers![0].response='rpc';
  await request('configure',{instanceId:'test-instance',configuration:config,sandbox});
  await request('resume');
  await assert.rejects(request('call',{input,deadline:Date.now()+4000}),/connection closed|without replying/i);
});

test('stopping an INSTANCE terminates a sandboxed command that ignores SIGINT', bwrap, async t=>{
  const ready=Promise.withResolvers<void>();
  const spawn:typeof spawnAppCommand=job=>{
    const child=spawnAppCommand(job,true);
    child.stdout?.once('data',()=>ready.resolve());
    return child;
  };
  const instance=direct(t,configuration(process.execPath,['-e',
    'process.on("SIGINT",()=>{});process.stdout.write("ready");setInterval(()=>{},1000);']),sandbox,spawn);
  const pending=instance.call(input,Date.now()+5000);
  const rejected=assert.rejects(pending,/APP stopped/);
  await Promise.race([ready.promise,pending]);
  await instance.close();
  await rejected;
  assert.equal(instance.state().active,0);
});

test('an invalid sandbox fails before the INSTANCE starts a command', bwrap, async t=>{
  const instance=direct(t,configuration(process.execPath,['-e','process.stdout.write("false")']),
    {read:['relative'],write:[],network:false});
  await assert.rejects(instance.call(input,Date.now()+5000),/absolute|relative|invalid/i);
  assert.equal(instance.state().active,0);
});

test('failed OS namespace setup does not execute the workload on the host', {
  skip: process.env.PAPPAI_TEST_BWRAP_DENIED !== '1', timeout: 10000,
}, async t=>{
  const dir=mkdtempSync('/var/tmp/pappai-namespace-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const marker=join(dir,'started');
  const instance=direct(t,configuration(process.execPath,['-e',
    'require("node:fs").writeFileSync(process.argv[1],"started");process.stdout.write("true");',marker]),
    {read:[],write:[dir],network:false});
  await assert.rejects(instance.call(input,Date.now()+5000),/exited|not permitted|sandbox/i);
  assert.equal(existsSync(marker),false);
});

test('bubblewrap reads only granted inputs and uses a private network namespace', bwrap, async t=>{
  const dir=mkdtempSync('/var/pappai-grants-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const allowed=join(dir,'allowed'), hidden=join(dir,'hidden');
  writeFileSync(allowed,'reader');
  writeFileSync(hidden,'hidden');
  const hostNet=statSync('/proc/self/ns/net').ino;
  const script=[
    'const fs=require("node:fs");',
    'process.stdout.write(JSON.stringify({text:fs.readFileSync(process.argv[1],"utf8"),',
    'hidden:fs.existsSync(process.argv[2]),net:fs.statSync("/proc/self/ns/net").ino}));',
  ].join('\n');
  const instance=direct(t,configuration(process.execPath,['-e',script,allowed,hidden]),
    {read:[allowed],write:[],network:false});
  const result=await instance.call(input,Date.now()+5000) as {text:string;hidden:boolean;net:number};
  assert.equal(result.text,'reader');
  assert.equal(result.hidden,false);
  assert.notEqual(result.net,hostNet);
});

test('sandbox can enter a work directory without receiving its contents', bwrap, async t=>{
  const dir=mkdtempSync('/var/pappai-cwd-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'private'),'hidden');
  const script='process.stdout.write(JSON.stringify([process.cwd(),require("node:fs").readdirSync(".")]));';
  const instance=direct(t,configuration(process.execPath,['-e',script],dir));
  assert.deepEqual(await instance.call(input,Date.now()+5000),[dir,[]]);
});

test('a failed exec reports diagnostics and an ordinary nonzero exit fails the call', bwrap, async t=>{
  for (const command of ['/bin/pappai-missing','/bin/false']) {
    let stderr='';
    const instance=direct(t,configuration(command),sandbox,job=>{
      const child=spawnAppCommand(job,true);
      child.stderr?.on('data',bytes=>{stderr+=bytes.toString();});
      return child;
    });
    await assert.rejects(instance.call(input,Date.now()+5000),/exited with status/);
    if (command==='/bin/pappai-missing') assert.match(stderr,/no such file|not found/i);
    else assert.equal(stderr,'');
  }
});
