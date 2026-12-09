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
