import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import { Store } from '../src/store.ts';
import { attachTerminals } from '../src/terminal.ts';
import { sandboxPrivateTmp } from '../src/sandbox.ts';

test('terminal upgrade checks origin, host and session; Linux bridge provides a controlling PTY', {timeout: 10000}, async () => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const user = store.create('~', 'user', {name: 'terminal test', email: 'terminal@example.test', permissions: []});
  store.setStatus(user.id, 'working');
  const admin = store.create('~', 'user', {name: 'direct terminal', email: 'direct@example.test', permissions: null});
  store.setStatus(admin.id, 'working');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = new URL('http://127.0.0.1:' + server.address().port);
  const sessions = new Map([['test=session', user.id], ['test=admin', admin.id]]);
  const terminals = attachTerminals(server, origin, store, req => sessions.get(req.headers.cookie ?? '') ?? null);
  const base = 'ws://' + origin.host;
  const url = base + '/api/ws/terminal?start=manual';
  try {
    for (const [headers, expected] of [
      [{origin: origin.origin}, 401],
      [{origin: 'https://other.example', cookie: 'test=session'}, 403],
      [{origin: origin.origin, host: 'other.example', cookie: 'test=session'}, 403],
    ] as const) {
      const ws = new WebSocket(url, {headers});
      const [error] = await once(ws, 'error');
      assert.match(error.message, new RegExp(String(expected)));
    }
    for (const path of ['/api/ws/terminal?start=manual','/api/ws/terminal?start=manual&sandbox=1']) {
      const ws = new WebSocket(base+path, {origin:origin.origin});
      assert.match((await once(ws,'error'))[0].message,/401/);
    }
    for (const path of ['/api/ws/missing','/ws/terminal','/ws/terminal?start=manual','/api/ws/terminal',
      '/api/ws/terminal?sandbox=1','/api/ws/terminal?sandbox=2','/api/ws/web/',
      '/api/ws/terminal?start=other', '/api/ws/terminal?start=manual&command=echo']) {
      const ws = new WebSocket(base+path, {origin:origin.origin});
      assert.match((await once(ws,'error'))[0].message,/404/);
    }
    async function manual(payload: object, cookie = 'test=session', force = false) {
      const ws = new WebSocket(url + (force ? '&sandbox=1' : ''), {
        headers: {origin: origin.origin, cookie},
      });
      const messages: any[] = [];
      ws.on('message', (data, binary) => {
        if (binary) {
          messages.push(data.toString());
          ws.send(JSON.stringify({rendered: data.length}));
        } else {
          messages.push(JSON.parse(data.toString()));
        }
      });
      const closed = once(ws, 'close');
      await once(ws, 'open');
      ws.send(JSON.stringify(payload));
      const [code] = await closed;
      return {messages, code};
    }
    const invalid = await manual({argv:[]});
    assert.equal(invalid.code, 1008);
    assert.deepEqual(invalid.messages.map(m => m.startFailed), [true]);
    const legacy = await manual({command:'stty size'});
    assert.equal(legacy.code, 1008);
    assert.equal(legacy.messages[0].startFailed, true);
    const partialSize = await manual({argv:['stty','size'],rows:42}, 'test=admin');
    assert.equal(partialSize.code, 1008);
    assert.equal(partialSize.messages[0].startFailed, true);
    sessions.set('test=revoked', user.id);
    const revoked = new WebSocket(url, {headers: {origin: origin.origin, cookie: 'test=revoked'}});
    const notices: string[] = [];
    revoked.on('message', raw => notices.push(raw.toString()));
    await once(revoked, 'open');
    sessions.delete('test=revoked');
    revoked.send(JSON.stringify({argv:['/bin/true']}));
    assert.equal((await once(revoked, 'close'))[0], 1006);
    assert.deepEqual(notices, []);

    const bwrap = process.env.PAPPAI_TEST_BWRAP === '1';
    const modes: [string, boolean, boolean][] = [];
    if (process.platform === 'linux' && process.getuid?.() === 0) modes.push(['test=admin', false, false]);
    if (bwrap) modes.push(['test=session', false, true], ['test=admin', true, true]);
    store.manage(admin.id,admin.id,'$.user.env.set',{key:'ENV_TEST_MARKER',value:'configured'});
    for (const [cookie, force, sandboxed] of modes) {
      if (cookie==='test=admin') {
        const env=await manual({argv:['/bin/sh','-c','echo "${ENV_TEST_MARKER:-absent}"']},cookie,force);
        assert.equal(env.messages.slice(1,-1).join('').trim(),sandboxed ? 'configured' : 'absent');
      }
      const size = await manual({argv:['stty','size'],cols:101,rows:38}, cookie, force);
      assert.deepEqual(size.messages, [{started: true, program: 'stty', sandboxed}, '38 101\r\n', {exitCode: 0}]);
      const run = await manual({argv:['printf','%s','$(echo expanded) {"exitCode":42}']}, cookie, force);
      assert.deepEqual(run.messages[0], {started: true, program: 'printf', sandboxed});
      assert.equal(run.messages.slice(1, -1).join(''), '$(echo expanded) {"exitCode":42}');
      assert.deepEqual(run.messages.at(-1), {exitCode: 0});
      assert.equal(run.code, 1000);
      const failure = await manual({argv:['/nonexistent/terminal-binary']}, cookie, force);
      assert.equal(failure.messages.length, 1);
      assert.equal(failure.messages[0].startFailed, true);
      assert.ok(failure.messages[0].error);
      assert.equal(failure.code, 1011);
      for (const [script, exitCode] of [['exit 127', 127], ['kill -TERM $$', -15]] as const) {
        const run = await manual({argv:['/bin/sh','-c',script]}, cookie, force);
        assert.deepEqual(run.messages, [{started: true, program: '/bin/sh', sandboxed}, {exitCode}]);
        assert.equal(run.code, 1000);
      }
      const large = await manual({argv:['python3','-c',"print('x' * 524288, end='')"]}, cookie, force);
      assert.equal(large.messages.slice(1, -1).join(''), 'x'.repeat(524288));
      assert.deepEqual(large.messages.at(-1), {exitCode: 0});
    }
    if (bwrap) {
      const adminSandbox = await manual(
        {argv:['/bin/sh','-ec','file=$(mktemp /workspace/terminal-test.XXXXXX); rm "$file"; file=$(mktemp /tmp/terminal-test.XXXXXX); rm "$file"; if file=$(mktemp /etc/terminal-test.XXXXXX 2>/dev/null); then rm "$file"; exit 1; fi; test ! -e /run/pappai/private; readlink /proc/self/ns/net']},
        'test=admin', true);
      assert.deepEqual(adminSandbox.messages, [
        {started:true,program:'/bin/sh',sandboxed:true},
        readlinkSync('/proc/self/ns/net')+'\r\n',
        {exitCode:0},
      ]);
      const restrictedWorkspace = await manual({argv:['/bin/sh','-c','test ! -e /workspace']},'test=session',true);
      assert.deepEqual(restrictedWorkspace.messages.at(-1),{exitCode:0});
      const restricted = store.create('~', 'user', {name: 'masked interpreter', email: 'masked@example.test',
        permissions: [{read: '/usr', deny: true}]});
      sessions.set('test=masked', restricted.id);
      const setupFailure = await manual({argv:['/bin/true']}, 'test=masked');
      assert.equal(setupFailure.code, 1011);
      assert.equal(setupFailure.messages.length, 1);
      assert.equal(setupFailure.messages[0].startFailed, true);
      assert.ok(setupFailure.messages[0].error);
      const ws = new WebSocket(url, {headers: {origin: origin.origin, cookie: 'test=session'}});
      let output = '', mode;
      ws.on('message', (data, binary) => {
        if (binary) output += data.toString();
        else {
          const info = JSON.parse(data.toString());
          if (info.error) output += info.error;
          else if (info.started) mode = info.sandboxed;
        }
      });
      await once(ws, 'open');
      ws.send(JSON.stringify({argv:['/bin/sh','-i'],rows:35,cols:90}));
      ws.send(Buffer.from("test -t 0 && test ! -e /opt/pappai/src && stty size; exit\r"));
      await once(ws, 'close');
      assert.equal(mode, true);
      assert.match(output, /35 90/, output);
    }
  } finally {
    await terminals.close();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});

test('manual terminals use the working directory selected in Files or in the launch form', {
  timeout:30000,skip:process.env.PAPPAI_TEST_BWRAP!=='1',
}, async t => {
  const db=new DatabaseSync(':memory:');
  const store=new Store(db);
  const admin=store.ensureAdmin('file-terminal@example.test');
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin=new URL('http://127.0.0.1:'+server.address().port);
  const limited=store.create('~','user',{name:'limited terminal',permissions:[]});
  store.setStatus(limited.id,'working');
  const terminals=attachTerminals(server,origin,store,req=>req.headers.cookie==='user=limited'?limited.id:admin.id);
  t.after(async()=>{ await terminals.close(); server.close(); db.close(); });
  const folder='pappai terminal cwd test';
  const tmp=sandboxPrivateTmp(admin.id);
  mkdirSync(tmp+'/'+folder,{recursive:true});
  writeFileSync(tmp+'/'+folder+'/input','working input');
  writeFileSync(tmp+'/'+folder+'/tool','#!/bin/sh\npwd\ncat input\n',{mode:0o755});
  async function run(request:object,sandbox:boolean,cookie='user=admin') {
    const ws=new WebSocket('ws://'+origin.host+'/api/ws/terminal?start=manual'+(sandbox?'&sandbox=1':''),
      {headers:{origin:origin.origin,cookie}});
    const closed=once(ws,'close');
    const messages:{started?:boolean;sandboxed?:boolean;exitCode?:number}[]=[];
    const output:string[]=[];
    ws.on('message',(data,binary)=>{
      if (binary) { output.push(data.toString()); ws.send(JSON.stringify({rendered:data.length})); }
      else messages.push(JSON.parse(data.toString()));
    });
    await once(ws,'open');
    ws.send(JSON.stringify(request));
    await closed;
    assert.equal(messages[0].started,true,JSON.stringify(messages));
    assert.equal(messages[0].sandboxed,sandbox);
    assert.equal(messages.at(-1).exitCode,0);
    return output.join('').replaceAll('\r','');
  }
  const cwd='/tmp/'+folder;
  assert.equal(await run({cwd,argv:[cwd+'/tool']},true),cwd+'\nworking input');
  assert.equal(await run({cwd,argv:[cwd+'/tool'],fileView:'sandbox'},false),tmp+'/'+folder+'\nworking input');
  assert.equal(await run({cwd:'/workspace',argv:['/bin/pwd']},true,'user=limited'),'/workspace\n');
});
