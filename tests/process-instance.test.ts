import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { ProcessInstance } from '../src/process-instance.ts';

test('a process pipe passes bytes in both directions and reports the exit code', async t=>{
  const instance=new ProcessInstance('app',{
    settings:{cwd:'/',features:{watch:{type:'method',pipe:true}},
      triggers:[{method:'watch',run:{command:process.execPath,args:['-e',
        'process.stdin.pipe(process.stdout); process.stderr.write("warning"); process.exitCode=7;']},
        response:'stdio'}]},options:{},
  },null,job=>spawn(job.settings.command,job.settings.args,{stdio:'pipe'}));
  t.after(()=>instance.close());
  instance.openPipe({id:'job',from:'caller',method:'watch',streamMode:'pipe'},Date.now()+5000);
  const first=await instance.readPipe('job');
  assert.equal(first.started,true);
  const bytes=Buffer.from([0,5,255,1]);
  await instance.writePipe('job',bytes.toString('base64'));
  await instance.writePipe('job');
  const frames=[...first.frames];
  for (;;) {
    const batch=await instance.readPipe('job');
    frames.push(...batch.frames);
    if (batch.code!==undefined) { assert.equal(batch.code,7); break; }
  }
  const collect=(kind:number)=>Buffer.concat(frames.filter(frame=>frame.kind===kind).map(frame=>Buffer.from(frame.data,'base64')));
  assert.deepEqual(collect(1),bytes);
  assert.equal(collect(2).toString(),'warning');
  instance.closePipe('job');
});

test('a process instance schedules a command and passes patterned input with EOF', async t => {
  const instance = new ProcessInstance('reports',{
    settings:{
      cwd:'/workspace',queue:{slots:1},
      features:{report:{type:'method',version:'1',description:'Generate a report'}},
      triggers:[{method:'report',run:{command:process.execPath,args:['-e',
        'const fs=require("node:fs"); process.stdout.write(JSON.stringify({input:fs.readFileSync(0,"utf8")}))']},
        input:{stdin:[{from:'parameters',select:'/input/format'},'\n',{from:'parameters',select:'/input'}]},
        response:{stdout:'json'}}],
    },options:{},
  },null,job=>spawn(job.settings.command,job.settings.args,{stdio:'pipe'}));
  t.after(()=>instance.close());
  assert.deepEqual(await instance.call({id:'job',from:'caller',method:'report',data:{format:'json'}},Date.now()+5000),{
    input:'json\n{"format":"json"}',
  });
  assert.deepEqual(instance.state(),{active:0,slots:{busy:0,limit:1},queue:{pending:0,limit:100},restarting:false});
});

test('a process instance queues both inputs and rejects overflow without evicting accepted work', async t => {
  const instance = new ProcessInstance('inbox',{
    settings:{
      cwd:'/workspace',queue:{slots:1},
      features:{report:{type:'method',version:'1',description:'Generate a report'}},
      triggers:[
        {node:'producer',events:{alarm:{type:'number'}},run:{command:process.execPath,args:['-e','setTimeout(()=>{},60000)']}},
        {method:'report',run:{command:process.execPath,args:['-e','process.stdout.write("ok")']},response:{stdout:'text'}},
      ],
    },options:{},
  },null,job=>spawn(job.settings.command,job.settings.args,{stdio:'pipe'}));
  t.after(()=>instance.close());
  instance.event({id:'ignored-source',from:'other',event:'alarm',data:5,nodeMatches:[false]});
  instance.event({id:'ignored-schema',from:'producer',event:'alarm',data:'bad',nodeMatches:[true]});
  assert.equal(instance.state().active,0);
  instance.event({id:'accepted',from:'producer',event:'alarm',data:5,nodeMatches:[true]});
  const deadline=Date.now()+5000;
  const calls=Array.from({length:100},(_,index)=>
    instance.call({id:String(index),from:'caller',method:'report',data:null},deadline).catch(error=>error.message));
  await assert.rejects(instance.call({id:'overflow',from:'caller',method:'report',data:null},deadline),/full/);
  const state=instance.state();
  assert.deepEqual(state.slots,{busy:1,limit:1});
  assert.deepEqual(state.queue,{pending:100,limit:100});
  assert.equal(state.restarting,false);
  for (let index=1;index<calls.length;index++) instance.cancel(String(index));
  instance.cancel('accepted:0');
  assert.equal(await calls[0],'ok');
  assert.deepEqual(await Promise.all(calls.slice(1)),Array(99).fill('Call cancelled'));
});
