import {execFileSync,spawnSync} from 'node:child_process';
import {lstatSync,existsSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import assert from 'node:assert/strict';
const [, ,binary,socket,admin]=process.argv;
const identity=JSON.parse(execFileSync('/usr/local/bin/pappai',['me'],{encoding:'utf8'}));
const visible=JSON.parse(execFileSync('/usr/local/bin/pappai',['discover'],{encoding:'utf8'}));
const adminRpc=spawnSync('/usr/local/bin/pappai',['call','~','$.runners.list','{}'],{stdio:'ignore'}).status===0;
const state=admin ? null : lstatSync('/run/pappai/codex-home').ino;
assert.ok(existsSync(join(dirname(binary),'codex-code-mode-host')));
if (!admin) writeFileSync('/run/pappai/codex-home/session','private',{flag:'wx'});
console.log('READY '+JSON.stringify({id:identity.id,admin:admin ?? null,adminRpc,workspaceVisible:visible.some(node=>node.id==='~'),cwd:process.cwd(),
  outsideWorkspace:existsSync('/var/pappai-terminal-fixture'),
  parentTemp:existsSync('/tmp/terminal-parent-marker'),
  modelSocket:lstatSync(socket).isSocket(),binary:existsSync(binary),privateTree:existsSync('/run/pappai/private'),state}));
process.stdin.once('data',()=>process.exit(0));
