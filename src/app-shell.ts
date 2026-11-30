import {closeSync} from 'node:fs';
import {join} from 'node:path';
import {openDirectory} from './file-view.ts';
import type { Readable } from 'node:stream';
import { sandboxPrivateTmp, spawnAppCommand } from './sandbox.ts';
import type { Sandbox } from './runner.ts';

export function checkAppDirectory(appId:string,cwd:string) {
  const path=cwd==='/tmp' || cwd.startsWith('/tmp/') ? join(sandboxPrivateTmp(appId),cwd.slice(4)) : cwd;
  try { closeSync(openDirectory(path)); } catch { throw Error('APP working directory unavailable: '+cwd); }
}

// The model never shares a mount namespace or environment with its command.
export function runAppShell(appId:string, sandbox:Sandbox, cwd:string, command:string, signal:AbortSignal) {
  signal.throwIfAborted();
  if (typeof command!=='string' || !command || command.includes('\0') || Buffer.byteLength(command)>65536)
    throw Error('Invalid APP shell command');
  const child=spawnAppCommand({appId,sandbox,settings:{command:'/bin/sh',args:['-c',command],cwd,env:{HOME:'/tmp'}}});
  child.stdin!.end();
  (child.stdio[4] as Readable).resume();
  return new Promise<{exitCode:number|null;stdout:string;stderr:string}>((resolve,reject)=>{
    const stdout:Buffer[]=[], stderr:Buffer[]=[];
    let size=0, issue:string|undefined;
    function stop(reason:string) { issue ??= reason; child.kill('SIGKILL'); }
    function collect(target:Buffer[],data:Buffer) {
      size+=data.length;
      if (size<=512*1024) target.push(data);
      else stop('APP shell output exceeds 512 KiB');
    }
    const abort=()=>stop('APP executor stopped');
    const timer=setTimeout(()=>stop('APP shell timed out'),60_000);
    signal.addEventListener('abort',abort,{once:true});
    child.stdout!.on('data',data=>collect(stdout,data));
    child.stderr!.on('data',data=>collect(stderr,data));
    child.on('error',err=>{issue=err.message;});
    child.once('close',exitCode=>{
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      if (issue) reject(Error(issue));
      else resolve({exitCode,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()});
    });
  });
}
