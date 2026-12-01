import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Controller } from '../src/controller.ts';
import { prepare } from '../src/manifest.ts';

const method = 'message.extractText';
const manifest = {
  run: {
    type: 'process',
    settings: {
      cwd: '/opt/example',
      command: 'node',
      args: ['extract.mjs'],
      features: {
        [method]: {
          type: 'method',
          description: '',
          version: '1',
          schema: { input: { type: 'object' }, output: { type: 'string' } },
        },
      },
    },
  },
  executors: { mode: 'oneShot', poolSize: 1 },
};
function fixture() {
  const node = { id: 'app', type: 'app', status: 'working', manifest };
  const store = {
    get: () => node,
    visible: () => [node],
    allows: (actor: string) => actor === 'owner',
    canDiscover: () => true,
    workingApps: () => [node],
    sandbox: () => null,
    setStatus: (_id, status) => {
      node.status = status;
    },
  };
  const runner = Object.assign(new EventEmitter(), {
    jobs: [],
    errors: [],
    dispatch(job) {
      this.jobs.push(job);
    },
    rejectReply(id, message) {
      this.errors.push({ id, message });
    },
  });
  return { runner, node, controller: new Controller(store, runner) };
}
test('help describes core operations and preserves the manifest author’s documentation', () => {
  const { controller, node } = fixture();
  node.manifest = structuredClone(manifest);
  node.manifest.run.settings.features[method].description = 'Trim a message.';
  const result = controller.help('owner', {node: 'app', features: ['$.app.restart', method]});
  assert.equal(result['$.app.restart'].description, 'Restart execution and preserve queued work.');
  assert.equal(result[method].description, 'Trim a message.');
});

test('contractChanged observes applied features and ignores runtime-only changes', async () => {
  const {controller, node} = fixture();
  const help = () => controller.help('owner', {node: 'app', features:true, doc:true, schema:true});
  const notices = [];
  controller.emitSystem = (from, event, data) => notices.push({from, event, data, feature:help()[method]});
  assert.equal(help()['$.node.contractChanged']?.type, 'event');
  const next = structuredClone(manifest);
  const apply = () => controller.applyManifest('app', next, () => { node.manifest = structuredClone(next); });
  next.run.settings.args = ['different.mjs'];
  apply();
  await Promise.resolve();
  assert.deepEqual(notices, []);
  next.run.settings.features[method].doc = 'Updated documentation.';
  apply();
  await Promise.resolve();
  assert.deepEqual(notices, [{from:'app', event:'$.node.contractChanged', data:{}, feature:help()[method]}]);
  assert.equal(notices[0].feature.doc, 'Updated documentation.');
  delete next.run.settings.features[method];
  apply();
  await Promise.resolve();
  assert.equal(notices.length, 2);
  assert.equal(notices[1].feature, undefined);
});
test('help counts registered descendants of any type independently of the selection', () => {
  const {controller, node} = fixture();
  node.manifest = structuredClone(manifest);
  Object.assign(node.manifest.run.settings.features, {
    'chat.send': {type:'method', version:'2', description:'Send.', schema:{input:{}, output:false}},
    'chat.send.example.dice': {type:'document', version:'1', description:'Dice', doc:''},
    'chat.send.done': {type:'event', version:'1', description:'Sent', schema:{data:true}},
    'chat.send.done.details': {version:'1', description:'Details'},
    'chat.sender': {version:'1', description:'Sender'},
  });
  const help = (params = {}) => controller.help('owner', {node:'app', ...params});
  assert.deepEqual(help()['chat.send'], {type:'method', version:'2', description:'Send.', provides:{events:1,documents:2}});
  assert.equal(help()['chat.send.done'], undefined);
  assert.equal(help()['chat.sender'].type, 'document');
  assert.deepEqual(Object.keys(help({features:'chat.send.*'})), ['chat.send.done']);
  const selected = help({features:['chat.send','chat.send.**'], description:false, schema:true, doc:true});
  assert.deepEqual(selected['chat.send'].schema, {input:{},output:false});
  assert.deepEqual(selected['chat.send.done'], {type:'event',version:'1',schema:{data:true},provides:{documents:1}});
  assert.deepEqual(selected['chat.send.example.dice'], {type:'document',version:'1',doc:''});
  assert.ok(help({features:true})['chat.send.done.details']);
  assert.deepEqual(Object.keys(help({features:[]})), []);
  for (const params of [{schema:'**'}, {features:false}, {features:['**.bad']}, {docs:true}])
    assert.throws(() => help(params), /help/);
});

test('forbidden, invalid version and invalid input are rejected before dispatch', async () => {
  const { controller, runner } = fixture();
  await assert.rejects(controller.call('other', { node: 'app', method }), /permission/i);
  await assert.rejects(controller.call('owner', { node: 'app', method, version: '2' }), /version/i);
  await assert.rejects(controller.call('owner', { node: 'app', method, data: 17 }), /schema/i);
  assert.equal(runner.jobs.length, 0);
  assert.throws(() => prepare({ ...manifest, executors: { mode: 'persistent', poolSize: 2 } }));
});
test('invalid reply leaves call open and output is accepted only once', async () => {
  const { controller, runner } = fixture();
  const pending = controller.call('owner', { node: 'app', method, data: { text: 'hello' } });
  const { id, appId } = runner.jobs[0];
  runner.emit('reply', { id, appId, result: 3 });
  assert.equal(runner.errors.length, 1);
  runner.emit('reply', { id, appId, result: 'hello' });
  runner.emit('exit', { id, appId });
  assert.equal(await pending, 'hello');
});
test('host loss terminates queued and assigned calls once and persists error', async () => {
  const { controller, runner, node } = fixture();
  const calls = Promise.allSettled([
    controller.call('owner', { node: 'app', method, data: {} }),
    controller.call('owner', { node: 'app', method, data: {} }),
  ]);
  assert.equal(runner.jobs.length, 1);
  runner.emit('lost', 'host exited');
  assert.ok((await calls).every((r) => r.status === 'rejected'));
  assert.equal(node.status, 'error');
  assert.equal(runner.jobs.length, 1);
});
test('timeout removes queued work; cancellation closes an assigned call without reusing its slot', async () => {
  const { controller, runner } = fixture();
  const signal = new AbortController();
  const params = { node: 'app', method, data: {} };
  const active = controller.call('owner', params, signal.signal);
  const expired = controller.call('owner', { ...params, timeoutMs: 5 });
  await assert.rejects(expired, /timed out/i);
  signal.abort();
  await assert.rejects(active, /cancelled/i);
  const next = controller.call('owner', params);
  assert.equal(runner.jobs.length, 1);
  const first = runner.jobs[0];
  runner.emit('reply', { ...first, result: 'late' });
  assert.equal(runner.errors.length, 1);
  runner.emit('exit', first);
  assert.equal(runner.jobs.length, 2);
  runner.emit('reply', { ...runner.jobs[1], result: 'done' });
  assert.equal(await next, 'done');
});
test('local schema references are validated without changing data', () => {
  const m = structuredClone(manifest);
  m.run.settings.features[method].schema.input = {
    $defs: { x: { type: 'integer' } },
    $ref: '#/$defs/x',
  };
  const f = prepare(m).features.get(method);
  assert.equal(f.input(1), true);
  assert.equal(f.input('1'), false);
});
test('only synchronous schemas can admit a call', () => {
  const m = structuredClone(manifest);
  m.run.settings.features[method].schema.input = { $async: true, type: 'integer' };
  assert.throws(() => prepare(m), /async/i);
});

test('persistent chat steers only matching senders and serves controls while the turn is busy', async () => {
  const features=Object.fromEntries(['agent.sendMessage','agent.getHistory','agent.status.get','agent.context.compact','agent.interrupt','custom']
    .map(name=>[name,{type:'method',version:'1',description:name}]));
  const app={id:'chat',type:'app',status:'working',manifest:{run:{type:'alias',settings:{features}},executors:{mode:'persistent'}}};
  const store={get:()=>app,allows:actor=>actor!=='denied',sandbox:()=>null};
  const jobs=[], deliveries=[], notices=[];
  const runner=Object.assign(new EventEmitter(),{
    dispatch:job=>jobs.push(job),deliver:(_,item)=>deliveries.push(item),notify:(_,msg)=>notices.push(msg),stop(){},
  });
  const controller=new Controller(store,runner,{isCodex:name=>name==='alias'});
  const call=(actor,method,data={})=>controller.call(actor,{node:app.id,method,data,timeoutMs:2000});
  const send=(actor,input)=>call(actor,'agent.sendMessage',{input});
  const first=await send('alice','first');
  assert.deepEqual(first,{accepted:true,messageId:jobs[0].id});
  const workerId=jobs[0].id, appId=app.id;
  const complete=id=>runner.emit('written',{id,workerId,appId});
  const steer=(id,result)=>runner.emit('steered',{id,workerId,appId,result});
  const history=call('alice','agent.getHistory');
  runner.emit('started',{id:workerId,appId,chatControls:true});
  const reply=(id,result)=>runner.emit('reply',{id,workerId,appId,result});
  assert.equal(notices[0].chat.method,'agent.getHistory');
  reply(notices[0].chat.id,{messages:[]});
  assert.deepEqual(await history,{messages:[]});
  const other=await send('bob','queued');
  assert.equal(notices.length,1);
  const second=await send('alice','follow up');
  assert.equal(notices[1].expectedWorkId,first.messageId);
  assert.equal(notices[1].steer.id,second.messageId);
  steer(second.messageId,true);
  const third=await send('alice','turn already finished');
  const status=call('alice','agent.status.get');
  assert.equal(notices.at(-1).chat.method,'agent.status.get');
  reply(notices.at(-1).chat.id,{status:'working',sender:'alice'});
  assert.deepEqual(await status,{status:'working',sender:'alice'});
  const interrupt=call('alice','agent.interrupt');
  reply(notices.at(-1).interrupt,{interrupted:true});
  assert.deepEqual(await interrupt,{interrupted:true});
  const compaction=call('alice','agent.context.compact');
  assert.equal(notices.at(-1).chat.method,'agent.context.compact');
  reply(notices.at(-1).chat.id,{accepted:true});
  assert.deepEqual(await compaction,{accepted:true});
  await assert.rejects(call('denied','agent.context.compact'),/Permission denied/);
  await assert.rejects(call('denied','agent.getHistory'),/Permission denied/);
  complete(first.messageId);
  assert.deepEqual(deliveries,[]);
  steer(third.messageId,false);
  assert.equal(deliveries[0].id,other.messageId);
  complete(other.messageId);
  assert.equal(deliveries[1].id,third.messageId);
  complete(third.messageId);
  const custom=call('alice','custom');
  const customId=deliveries.at(-1).id;
  const queued=await send('alice','after custom method');
  assert.equal(notices.filter(msg=>msg.steer).length,2);
  reply(customId,{});
  complete(customId);
  await custom;
  assert.equal(deliveries.at(-1).id,queued.messageId);
  const uncertain=await send('alice','sent before worker loss');
  assert.equal(notices.at(-1).steer.id,uncertain.messageId);
  const waiting=await send('bob','waiting at worker loss');
  runner.emit('exit',{id:workerId,appId});
  assert.equal(jobs[1].id,waiting.messageId);
  // An older worker keeps processing through regular deliveries.
  runner.emit('started',{id:waiting.messageId,appId});
  const legacy=await send('bob','legacy runner');
  assert.equal(notices.at(-1).steer.id,uncertain.messageId);
  runner.emit('written',{id:waiting.messageId,workerId:waiting.messageId,appId});
  assert.equal(deliveries.at(-1).id,legacy.messageId);
  controller.shutdown();
});

test('runner-owned APP calls enforce method permits and do not start an executor',async()=>{
  const method='agent.usage.get';
  const app={id:'app',type:'app',status:'stopped',manifest:{run:{type:'usage-runner',settings:{features:{
    [method]:{type:'method',version:'1',description:'Read usage'},
  }}},executors:{mode:'oneShot'}}};
  const store={get:()=>app,allows:(actor:string)=>actor==='allowed'};
  const runner=Object.assign(new EventEmitter(),{dispatch(){throw Error('Unexpected executor launch')}});
  const controller=new Controller(store as never,runner as never,{
    hasRunnerAppMethod:(name,key)=>name==='usage-runner' && key===method,
    runnerAppCall:async(name,id,key,data)=>{
      assert.deepEqual([name,id,key,data],['usage-runner','app',method,{}]);
      return {total:12};
    },
  });
  const call=(actor:string)=>controller.call(actor,{node:app.id,method,data:{}});
  assert.deepEqual(await call('allowed'),{total:12});
  await assert.rejects(call('denied'),/Permission denied/);
});
