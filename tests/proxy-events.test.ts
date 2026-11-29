import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';

import {spawnSync} from 'node:child_process';
import {manifestFor, preview, restore, suggestions} from '../src/proxy-events/model.mjs';
import {session} from '../src/proxy-events/session.mjs';

const rule = {name:'Inbox', target:'MAIL', method:'mail.send', when:'.event == "new"', data:'{text:.data.text}'};
const other = {...rule, name:'Fallback', target:'OTHER', when:'true', data:'.data'};
const event = {from:'SRC', event:'new', data:{text:'Coffee'}};
const linux = {skip: !existsSync('/usr/bin/jq') || !existsSync('/usr/bin/python3')};

test('proxy rules compile to one one-shot jq process, preserve order, and match the preview', linux, () => {
  const rules = [rule, other];
  const manifest = manifestFor(rules);
  assert.deepEqual(restore(manifest), rules);
  assert.deepEqual(preview(rules, JSON.stringify(event)), {rule:'Inbox',node:'MAIL',method:'mail.send',data:event.data});
  assert.equal(preview([rule], '{"event":"x"}'), null);
  const {settings,executors} = manifest.run.proxyEvents;
  assert.equal(settings.rpc.command, 'jq');
  assert.deepEqual(executors, {mode:'oneShot', poolSize:1});
  const runtime = (record:any, reply:any) => spawnSync('/usr/bin/jq', settings.rpc.args,
    {encoding:'utf8', input:[record, reply].map(r=>JSON.stringify(r)).join('\n')+'\n',timeout:2000});
  const ok = runtime(event,{id:'forward',result:null});
  assert.equal(ok.status,0,ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout),{id:'forward',method:'call',params:{node:'MAIL',method:'mail.send',data:event.data}});
  const fail = runtime({...event,event:'other'},{id:'forward',error:'Permission denied'});
  assert.notEqual(fail.status,0);
  assert.match(fail.stderr,/Permission denied/);
  assert.equal(JSON.parse(fail.stdout).params.node,'OTHER');
});

test('jq conditions are booleans and payloads have exactly one value; invalid fragments cannot reach Apply', linux, () => {
  for (const bad of ['empty','(1,2)']) {
    assert.throws(()=>preview([{...rule,data:bad}],JSON.stringify(event)), /exactly one/);
  }
  assert.throws(()=>preview([{...rule,when:'42'}],JSON.stringify(event)), /boolean/);
  assert.throws(()=>manifestFor([{...rule,when:'true) then (empty) else (true'}]), /when/);
  assert.throws(()=>preview([{...rule,data:'input'}],JSON.stringify(event)), /Only the delivered event/);
  const data = preview([{...rule,data:'$ENV # only public test data'}],JSON.stringify(event)).data;
  assert.deepEqual(data,{});
});

test('personal subscription suggestions keep selector syntax visible and skip disabled or denying rules', () => {
  const choices = suggestions([{node:'SRC',events:{'mail.new':{},'mail.*':true}},{node:'P/**',events:true},
    {node:'DENY',deny:true},{events:'hidden',enabled:false}]);
  assert.deepEqual(choices.filter(c=>c.filter).map(c=>c.filter),['.from == "SRC"','.event == "mail.new"']);
  assert.ok(choices.some(c=>c.filter === null && c.label.includes('mail.*')));
  assert.ok(choices.some(c=>c.filter === null && c.label.includes('P/**')));
});

test('setup tolerates inaccessible reads and separates saved manifest from a denied pair selection', () => {
  const writes:any[]=[];
  const request = (_cmd:string,_app:string,method:string,data:string) => {
    if(method === '$.app.manifest.set') { writes.push(JSON.parse(data)); return {}; }
    if(method === '$.app.runnerConfiguration.list') return {pairs:[{configuration:'proxyEvents',runner:'process'}]};
    if(method === '$.app.runnerConfiguration.get') return {selected:null};
    throw Error('Permission denied');
  };
  const api=session('APP','process',request);
  assert.deepEqual(writes,[]);
  assert.deepEqual(api.rules,[]);
  assert.match(api.warnings.join(' '),/Permission denied/);
  assert.match(api.applyWarning(),/Could not check/);
  assert.match(api.apply({run:{}}),/Manifest saved.*Permission denied/);
  assert.deepEqual(writes,[{source:{manifest:{run:{}}}}]);
});

test('editing an inline proxy retains its variant name, siblings and manifest subscriptions', linux, () => {
  const sibling = {settings:{features:{}},executors:{mode:'oneShot',poolSize:1}};
  const source = {manifest:{subscriptions:[{events:'new'}],run:{worker:manifestFor([rule]).run.proxyEvents, other:sibling}}};
  const api = session('A','process',(_cmd:string,_app:string,method:string) =>
    method === '$.app.manifest.get' ? source : {subscriptions:[]});
  assert.deepEqual(api.rules,[rule]);
  api.rules.push(other);
  const saved = api.generate();
  assert.deepEqual(saved.run.other,sibling);
  assert.deepEqual(saved.subscriptions,source.manifest.subscriptions);
  assert.deepEqual(saved.run.worker.templateData.rules,[rule,other]);
  assert.deepEqual(Object.keys(saved.run),['worker','other']);
});

const installed = '/usr/local/lib/pappai-proxy';
test('OpenTUI presents wide and narrow editors and reorders by keyboard', {
  skip: !existsSync(installed + '/ui.mjs') || !process.execArgv.includes('--experimental-ffi')
}, async () => {
  process.env.OPENTUI_LIBC='musl';

  const {createTestRenderer} = await import(installed + '/node_modules/@opentui/core/testing.js');
  const {show} = await import(installed + '/ui.mjs');
  const harness = await createTestRenderer({width:96,height:30});
  try {
    const rules = [structuredClone(rule), structuredClone(other)];
    show(harness.renderer, {rules,warnings:[],choices:[]});
    await harness.renderOnce();
    assert.match(harness.captureCharFrame(),/Payload · jq/);
    const lines = harness.captureCharFrame().split('\n');
    const row = lines.findIndex(line => line.includes('⠿ Inbox'));
    const grip = lines[row].indexOf('⠿');
    await harness.mockMouse.drag(grip,row,grip+3,row+1);
    assert.equal(rules[1].name,'Inbox');
    harness.renderer.keyInput.emit('keypress',{ctrl:true,shift:true,name:'up'});
    assert.equal(rules[0].name,'Inbox');
    harness.resize(48,24); await harness.renderOnce();
    assert.match(harness.captureCharFrame(),/Routing order/);
    assert.doesNotMatch(harness.captureCharFrame(),/Payload · jq/);
    harness.renderer.keyInput.emit('keypress',{name:'return'});
    await harness.renderOnce();
    assert.match(harness.captureCharFrame(),/Payload · jq/);
  } finally { await harness.dispose(); }
});
