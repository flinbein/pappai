import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Controller } from '../src/controller.ts';
import { ProcessRunner } from '../src/runner.ts';
import { Store } from '../src/store.ts';

test('losing a real runner host closes two calls and removes processes from its sandbox', {
  skip: process.env.PAPPAI_TEST_BWRAP !== '1', timeout: 15000,
}, async t => {
  const dir = mkdtempSync('/workspace/pappai-loss-');
  const log = join(dir, 'starts'), heartbeat = join(dir, 'heartbeat');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const owner = store.ensureAdmin('runner-test@localhost.test');
  const runner = new ProcessRunner();
  const events=Object.assign(new EventEmitter(),{respond:runner.respond.bind(runner)});
  runner.on('lost',issue=>events.emit('lost',issue,'process'));
  runner.on('exit',record=>events.emit('exit',record));
  for (const type of ['instanceExecutor','instanceCallAssign']) runner.on(type,record=>{
    events.emit(type,'process',record,(result,error)=>runner.profileSend({type:'instanceExecutorReply',id:record.id,result,error}));
  });
  // Observe actual call receipt and a living sandbox descendant before killing the host.
  const descendant = `setInterval(()=>require('node:fs').appendFileSync(process.argv[1],'x'),40)`;
  const script = `
    process.stdin.once('data',input=>{
      require('node:fs').appendFileSync(process.argv[1],input.toString()+'\\n');
      require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)},process.argv[2]]);
      setInterval(()=>{},1000);
    });
  `;
  const settings={cwd:dir,queue:{slots:1},
    features:{work:{type:'method',description:'Work',version:'1'}},
    triggers:[{method:'work',run:{command:'node',args:['-e',script,log,heartbeat]},
      input:{stdin:{from:'parameters',select:'/input'}},response:{stdout:'text'}}],
  };
  const controller = new Controller(store,events,{
    instanceConfiguration:()=>({settings,options:{}}),
    instanceRequest:(_runner,operation,data,signal,timeout)=>runner.adminCall('@instance.'+operation,data,signal,timeout),
  });
  t.after(async()=>{controller.shutdown();await runner.close();db.close();});
  const app = store.create('~','app',{name:'loss-probe',permissions:[{write:dir}],manifest:{
    configuration:'work',template:{settings},executors:{mode:'oneShot'},run:{type:'process',settings:{features:settings.features}},
  }});
  await once(runner,'runnerReady',{signal:AbortSignal.timeout(3000)});
  await controller.call(owner.id,{node:app.id,method:'$.lifecycle.start'});
  const input = {node:app.id,method:'work',timeoutMs:8000};
  const calls = Promise.allSettled([
    controller.call(owner.id,{...input,data:'first'}),
    controller.call(owner.id,{...input,data:'second'}),
  ]);
  for (let i = 0; i < 100 && !existsSync(heartbeat); i++) await delay(30);
  assert.ok(existsSync(heartbeat), 'executor and its descendant are active');
  const {snapshot}=await controller.call(owner.id,{node:app.id,method:'$.app.executors.get'});
  assert.deepEqual(snapshot.slots,{busy:1,limit:1});
  assert.equal(snapshot.queue.pending,1);
  process.kill(runner.pid!, 'SIGKILL');
  for (const result of await calls) {
    assert.equal(result.status,'rejected');
    if (result.status === 'rejected') assert.match(result.reason.message,/runner/i);
  }
  assert.equal(store.get(app.id)?.status,'error');
  assert.equal(readFileSync(log,'utf8').trim(),'first');
  await delay(200);
  const finalHeartbeat = readFileSync(heartbeat,'utf8');
  await delay(200);
  assert.equal(readFileSync(heartbeat,'utf8'),finalHeartbeat);
});
