import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { appWorld, method, sh } from './apps-helpers.ts';

const linux = process.env.PAPPAI_TEST_BWRAP === '1';

test('lifecycle', async () => {
  const w = appWorld();
  const id = w.ctx.tree.create('~', 'app', {name: 'a'}).id;
  assert.equal((await w.owner.call(id, '$.lifecycle.start')).error.code, 'pappai.invalid_input');
  await w.owner.call(id, '$.app.configure', {manifest: {handlers: {}, features: {}}});
  await w.owner.req('subscriptions.add', {subscriptions: [{id: 'a'}]});
  assert.deepEqual((await w.owner.call(id, '$.lifecycle.start')).result, {status: 'running'});
  assert.equal((await w.owner.call(id, '$.lifecycle.get')).result.status, 'running');
  assert.deepEqual((await w.owner.call(id, '$.lifecycle.stop')).result, {status: 'stopped'});
  assert.deepEqual(w.owner.out.filter(m => m.method === '$.event' && m.params.name === '$.lifecycle.changed').map(m => m.params.data.status), ['running', 'stopping', 'stopped']);
});

test('per-call results', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({
    handlers: {
      ret: sh('pappai return "{\\"echo\\": \\"$1\\"}"', {args: ['-c', 'pappai return "{\\"echo\\": \\"$1\\"}"', 'sh', '{{input.text}}']}),
      json: sh('echo \'{"n": 5}\'', {stdout: 'json'}),
      text: sh('printf hello', {stdout: 'text'}),
      zero: sh('true'), three: sh('exit 3'),
      bad: sh('pappai throw \'{"code": "x.bad", "message": "nope"}\''),
      sneaky: sh('pappai throw \'{"code": "pappai.timeout"}\''),
      wrong: sh('echo 7', {stdout: 'json'}),
      files: sh('cat /tmp/conf; echo', {stdout: 'text', tempFiles: {'/tmp/conf': {content: 'token={{secret.token}}'}}}),
      dies: sh('pappai fail broken; sleep 5'),
    },
    features: {
      'x.ret': method('ret', {schema: {input: {type: 'object', properties: {text: {type: 'string'}}, required: ['text']}}}),
      'x.json': method('json'), 'x.text': method('text'), 'x.zero': method('zero'), 'x.three': method('three'),
      'x.bad': method('bad'), 'x.sneaky': method('sneaky'), 'x.wrong': method('wrong', {schema: {result: {type: 'object'}}}),
      'x.files': method('files'), 'x.dies': method('dies'),
    },
  });
  await w.owner.call(id, '$.secrets.set', {key: 'token', value: 'T0K'});
  assert.deepEqual((await w.owner.call(id, 'x.ret', {text: 'hi'})).result, {echo: 'hi'});
  assert.equal((await w.owner.call(id, 'x.ret', {})).error.code, 'pappai.invalid_input');
  assert.deepEqual((await w.owner.call(id, 'x.json')).result, {n: 5});
  assert.equal((await w.owner.call(id, 'x.text')).result, 'hello');
  assert.deepEqual((await w.owner.call(id, 'x.zero')).result, {});
  assert.deepEqual((await w.owner.call(id, 'x.three')).error, {code: 'pappai.failed', message: 'The handler exited with status 3', data: {exitCode: 3}});
  assert.deepEqual((await w.owner.call(id, 'x.bad')).error, {code: 'x.bad', message: 'nope'});
  assert.equal((await w.owner.call(id, 'x.sneaky')).error.code, 'pappai.failed');
  assert.equal((await w.owner.call(id, 'x.wrong')).error.code, 'pappai.invalid_result');
  assert.equal((await w.owner.call(id, 'x.files')).result, 'token=T0K\n');
  assert.equal(existsSync(join(w.dir, 't', id, 'conf')), false);
  await w.owner.call(id, 'x.dies');
  assert.equal((await w.owner.call(id, '$.lifecycle.get')).result.status, 'error');
  assert.equal((await w.owner.call(id, 'x.zero')).error.code, 'pappai.app_stopped');
});

test('permissions and stopped apps', {skip: !linux}, async (t) => {
  const w = appWorld();
  t.after(() => w.stopAll());
  const id = await w.app({handlers: {zero: sh('true')}, features: {'x.zero': method('zero')}});
  const stranger = w.ctx.tree.create('~', 'app', {name: 's'}).id;
  assert.equal((await w.open(stranger).call(id, 'x.zero')).error.code, 'pappai.permission_denied');
  assert.equal((await w.owner.call(id, 'x.nope')).error.code, 'pappai.not_found');
  await w.owner.call(id, '$.lifecycle.stop');
  assert.equal((await w.owner.call(id, 'x.zero')).error.code, 'pappai.app_stopped');
});
