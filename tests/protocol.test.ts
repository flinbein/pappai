import assert from 'node:assert/strict';
import test from 'node:test';
import { encode, ERROR_CODES, LineReader, PappaiError, parseMessage } from '../src/protocol.ts';

test('request and response round trip', () => {
  assert.deepEqual(parseMessage(encode({id: 1, method: 'me', params: {}}).trim()), {id: 1, method: 'me', params: {}});
  assert.equal(encode({id: 1, result: {}}), '{"id":1,"result":{}}\n');
});

test('jsonrpc field is not produced', () => assert.ok(!encode({id: 1, result: 1}).includes('jsonrpc')));

test('invalid messages', () => {
  for (const s of ['x', '[]', '{"id":1}', '{"method":5}', '{"id":{},"method":"me"}'])
    assert.throws(() => parseMessage(s), (e: any) => e.code === 'pappai.invalid_request');
});

test('notifications and error responses parse', () => {
  assert.deepEqual(parseMessage('{"method":"$.event","params":{}}'), {method: '$.event', params: {}});
  assert.deepEqual(parseMessage('{"id":3,"error":{"code":"pappai.failed"}}'), {id: 3, error: {code: 'pappai.failed'}});
});

test('error codes', () => {
  assert.ok(ERROR_CODES.includes('pappai.version_mismatch') && ERROR_CODES.length === 19);
  assert.deepEqual(new PappaiError('pappai.not_found', 'No node').toJSON(), {code: 'pappai.not_found', message: 'No node'});
});

test('line reader splits and limits', () => {
  const lines: string[] = [];
  const r = new LineReader(l => lines.push(l), 8);
  r.push(Buffer.from('ab\ncd'));
  r.push(Buffer.from('e\n'));
  assert.deepEqual(lines, ['ab', 'cde']);
  assert.throws(() => r.push(Buffer.from('123456789')), (e: any) => e.code === 'pappai.invalid_request');
});

test('line reader skips a line that is too long when it may', () => {
  const lines: string[] = [], heads: string[] = [];
  const r = new LineReader(l => lines.push(l), 8, head => { heads.push(head); return head.startsWith('s'); });
  for (const part of ['ab\ns12345', '6789', '0000000000', '00\ncd\nsssssssss\ne', 'f\n']) r.push(Buffer.from(part));
  assert.deepEqual(lines, ['ab', 'cd', 'ef']);
  assert.deepEqual(heads, ['s123456789', 'sssssssss']);
  assert.throws(() => r.push(Buffer.from('123456789')), (e: any) => e.code === 'pappai.invalid_request');
});

test('line reader keeps multibyte characters split across chunks', () => {
  const lines: string[] = [];
  const r = new LineReader(l => lines.push(l));
  const bytes = Buffer.from('привет\n');
  r.push(bytes.subarray(0, 3));
  r.push(bytes.subarray(3));
  assert.deepEqual(lines, ['привет']);
});
