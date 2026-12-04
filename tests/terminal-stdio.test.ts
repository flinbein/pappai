import {test} from 'node:test';
import assert from 'node:assert/strict';
import {closeSync,linkSync,mkdtempSync,readFileSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {prepareStdioFiles} from '../src/terminal-files.ts';
import {sandboxPrivateTmp} from '../src/sandbox.ts';

test('terminal redirects use USER rights, preserve input on aliasing and confirm existing output', {skip:process.platform!=='linux'}, async () => {
  const dir=mkdtempSync(tmpdir()+'/pappai-stdio-');
  const input=dir+'/input', output=dir+'/output', alias=dir+'/alias';
  let canWrite=true;
  const view={sandbox:undefined,allows:(path:string,write=false)=>path.startsWith(dir+'/') && (!write || canWrite && path!==input)};
  const store={fileSnapshot:(id:string)=>{assert.equal(id,'USER');return view;}} as Parameters<typeof prepareStdioFiles>[0];
  let choices=0;
  try {
    writeFileSync(input,'input');writeFileSync(output,'previous');linkSync(input,alias);
    await assert.rejects(prepareStdioFiles(store,'USER',input,alias,async()=>{choices++;return 'replace';}),/same file/);
    assert.equal(choices,0);
    assert.equal(readFileSync(input,'utf8'),'input');
    const append=await prepareStdioFiles(store,'USER',input,output,async()=>{choices++;return 'append';});
    writeFileSync(append.output!,' continued');closeSync(append.output!);closeSync(append.input!);
    assert.equal(readFileSync(output,'utf8'),'previous continued');
    await assert.rejects(prepareStdioFiles(store,'USER',undefined,input,async()=>{choices++;return 'replace';}),/denied/);
    assert.equal(choices,1);
    await assert.rejects(prepareStdioFiles(store,'USER',undefined,output,async()=>{canWrite=false;return 'replace';}),/denied/);
    assert.equal(readFileSync(output,'utf8'),'previous continued');
    canWrite=true;
    const replace=await prepareStdioFiles(store,'USER',undefined,output,async()=>{choices++;return 'replace';});
    writeFileSync(replace.output!,'replacement');closeSync(replace.output!);
    assert.equal(readFileSync(output,'utf8'),'replacement');
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('sandboxed admin terminal uses the private tmp file selected in Files', {skip:process.platform!=='linux'}, async () => {
  const tmp=sandboxPrivateTmp('terminal-stdio-admin');
  const filename='selected-input';
  const store={fileSnapshot:(_actor:string,_context:unknown,_parent:unknown,forceSandbox?:boolean)=>({
    sandbox:forceSandbox ? {read:[],write:[],network:false} : null,
    allows:()=>true,
  })} as Parameters<typeof prepareStdioFiles>[0];
  writeFileSync(tmp+'/'+filename,'private data');
  try {
    const files=await prepareStdioFiles(store,'terminal-stdio-admin','/tmp/'+filename,undefined,
      async()=>{throw Error('Unexpected output confirmation');},undefined,true);
    try {assert.equal(readFileSync(files.input!,'utf8'),'private data');}
    finally {closeSync(files.input!);}
  } finally {unlinkSync(tmp+'/'+filename);}
});
