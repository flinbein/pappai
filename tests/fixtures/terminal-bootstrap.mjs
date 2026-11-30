import {execFileSync} from 'node:child_process';
import {lstatSync,existsSync,writeFileSync} from 'node:fs';
const [, ,binary,socket,admin]=process.argv;
const identity=JSON.parse(execFileSync('/usr/local/bin/pappai',['me'],{encoding:'utf8'}));
const state=admin ? null : lstatSync('/run/pappai/codex-home').ino;
if (!admin) writeFileSync('/run/pappai/codex-home/session','private',{flag:'wx'});
console.log('READY '+JSON.stringify({id:identity.id,admin:admin ?? null,cwd:process.cwd(),
  modelSocket:lstatSync(socket).isSocket(),binary:existsSync(binary),privateTree:existsSync('/run/pappai/private'),state}));
process.stdin.once('data',()=>process.exit(0));
