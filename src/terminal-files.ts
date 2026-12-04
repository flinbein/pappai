import {closeSync,fstatSync,ftruncateSync} from 'node:fs';
import {posix} from 'node:path';
import {openDirectory,openRegularFile} from './file-view.ts';
import {sandboxPrivateTmp} from './sandbox.ts';
import type {Store} from './store.ts';

export type OutputChoice='replace'|'append';
export type StdioFiles={input?:number;output?:number;check():void};

export function stdioPath(path:unknown):string {
  if (typeof path!=='string' || path.length>4096 || !posix.isAbsolute(path) || path.endsWith('/') ||
      path.includes('\0') || path.includes('//') || posix.normalize(path)!==path) throw Error('Enter an absolute server file path');
  return path;
}

export async function prepareStdioFiles(store:Pick<Store,'fileSnapshot'>,actor:string,inputPath:string|undefined,outputPath:string|undefined,
    choose:(path:string)=>Promise<OutputChoice>,authorize=()=>{},forceSandbox=false):Promise<StdioFiles> {
  let input:number|undefined, output:number|undefined;
  let privateTmp:boolean|undefined;
  function view() {
    authorize();
    const snapshot=store.fileSnapshot(actor,undefined,undefined,forceSandbox);
    for (const [path,write] of [[inputPath,false],[outputPath,true]] as const) {
      if (path && (!snapshot.allows(stdioPath(path),write) || /^\/(?:dev|proc|run|sys)(?:\/|$)/.test(path)))
        throw Error(write?'Output file access denied':'Input file access denied');
    }
    if ([inputPath,outputPath].some(path=>path?.startsWith('/tmp/'))) {
      if (privateTmp!==undefined && privateTmp!==!!snapshot.sandbox) throw Error('Server file view changed');
      privateTmp=!!snapshot.sandbox;
    }
    return snapshot;
  }
  function open(path:string,mode:'read'|'write'|'create',append=false) {
    const snapshot=view();
    if (!snapshot.sandbox || !path.startsWith('/tmp/')) return openRegularFile(path,mode,mode==='create',undefined,append);
    const base=openDirectory(sandboxPrivateTmp(actor));
    try {return openRegularFile(path.slice('/tmp'.length),mode,mode==='create',base,append);}
    finally {closeSync(base);}
  }
  function identity(fd:number) {
    const {dev,ino}=fstatSync(fd,{bigint:true});
    return `${dev}:${ino}`;
  }
  try {
    view();
    if (inputPath) input=open(inputPath,'read');
    if (outputPath) {
      try {output=open(outputPath,'create');}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
        output=open(outputPath,'write');
        const existing=identity(output);
        if (input!==undefined && identity(input)===existing) throw Error('Input and output point to the same file');
        closeSync(output);output=undefined;
        const choice=await choose(outputPath);
        output=open(outputPath,'write',choice==='append');
        if (identity(output)!==existing) throw Error('Output file changed while waiting for confirmation');
        if (choice==='replace') ftruncateSync(output,0);
      }
    }
    return {input,output,check:()=>{view();}};
  } catch (error) {
    if (input!==undefined) closeSync(input);
    if (output!==undefined) closeSync(output);
    throw error;
  }
}
