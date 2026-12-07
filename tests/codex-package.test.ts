import {configuredApp} from './configured-app.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createService } from '../src/server.ts';

test('installed Codex package imports an authorized profile and handles typed work through the controller', {
  skip: !(process.env.PAPPAI_TEST_CODEX_ENTRYPOINT && process.env.PAPPAI_TEST_CODEX_CLI && process.platform==='linux'),
  timeout:180_000,
}, async t => {
  const base='/run/pappai/private';
  await mkdir(base,{recursive:true,mode:0o700});
  const root=await mkdtemp(join(base,'pappai-integration-'));
  const source=await mkdtemp('/tmp/pappai-profile-source-');
  const authFile=join(source,'auth.json');
  const work=await mkdtemp('/workspace/codex-test-');
  t.after(()=>rm(work,{recursive:true,force:true}));
  const apiKey='synthetic-e2e-only';
  const turns:string[]=[];
  const modelRequests:{model:string,effort?:string,input:string}[]=[];
  const firstSessionRequest=Promise.withResolvers<void>();
  const releaseFirstSessionResponse=Promise.withResolvers<void>();
  let holdingFirstSession=false;
  const heldModelRequest=Promise.withResolvers<void>();
  const releaseModelResponse=Promise.withResolvers<void>();
  let holdingModelTurn=false;
  const workspaceResults = new Map<string,string>();
  let toolTarget = '', offeredTools:string[] = [];
  let persistentApp = '';
  let streamTarget = '', streamMode = '';
  const streamChunks:string[]=[];
  let streamExit:number|undefined;
  let providerFailure:unknown;
  let fileProbe=false;
  let probeImageTools=false;
  const waitingForInterrupt = Promise.withResolvers<void>();
  await writeFile(join(work,'AGENTS.md'),'PROJECT-INSTRUCTION-MARKER');
  await writeFile(authFile,JSON.stringify({OPENAI_API_KEY:apiKey}),{mode:0o600});
  const model=createServer(async(req,res)=>{
    if (req.url!=='/v1/responses' || req.headers.authorization!=='Bearer '+apiKey) { res.writeHead(401).end();return; }
    const body:Buffer[]=[];
    for await (const chunk of req) body.push(chunk);
    const request=JSON.parse(Buffer.concat(body).toString());
    turns.push(JSON.stringify(request.input));
    modelRequests.push({model:request.model,effort:request.reasoning?.effort,input:turns.at(-1)!});
    if (!holdingFirstSession && turns.at(-1)!.includes('NAMED-SESSION-MESSAGE')) {
      holdingFirstSession=true;
      firstSessionRequest.resolve();
      await releaseFirstSessionResponse.promise;
    }
    if (!holdingModelTurn && turns.at(-1)!.includes('HOLD-MODEL-CHANGE')) {
      holdingModelTurn=true;
      heldModelRequest.resolve();
      await releaseModelResponse.promise;
    }
    if (turns.at(-1)!.includes('HOLD-UNTIL-INTERRUPTED')) {
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_hold"}}\n\n');
      waitingForInterrupt.resolve();
      return;
    }
    const text=JSON.stringify({result:turns.length});
    const msg={type:'message',id:'msg_'+turns.length,role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
    const id='resp_'+turns.length;
    const toolTurn = turns.length === 4 && turns[3].includes('CHECK-WORKSPACE-TOOLS');
    const tools = [
      {name:'pappai_call',args:{node:toolTarget,method:'$.lifecycle.get',data:{}}},
      {name:'pappai_call',args:{node:toolTarget,method:'$.app.executors.get',data:{}}},
      {name:'pappai_discover',args:{}},
      {name:'pappai_help',args:{node:toolTarget,features:'$.app',description:false}},
      {name:'pappai_me',args:{}},
    ];
    let items:any[] = toolTurn ? tools.map(({name,args},index)=>({
      type:'function_call',name,call_id:'workspace_'+index,id:'fc_'+index,status:'completed',
      arguments:JSON.stringify(args),
    })) : [msg];
    if (!streamMode && request.input.some((i:any)=>JSON.stringify(i).includes('VERIFY-APP-SHELL')) &&
        !request.input.some((i:any)=>i.call_id==='shell-probe')) {
      items=[{type:'function_call',name:'exec_command',id:'fc_shell',call_id:'shell-probe',status:'completed',
        arguments:JSON.stringify({cmd:"pwd && touch marker && test ! -e /var/lib/pappai && test ! -e /run/pappai/private && echo isolated"})}];
    }
    if (streamMode) {
      try {
        const result=(id:string)=>request.input.find((i:any)=>i.type==='function_call_output' && i.call_id===id);
        const action=(name:string,id:string,args:object)=>[{type:'function_call',name,id:'fc_'+id,call_id:id,
          status:'completed',arguments:JSON.stringify(args)}];
        const output=(record:any)=>typeof record.output==='string' ? record.output : record.output[0].text;
        const completed=result('stream-probe');
        if (streamMode==='hold') {
          if (!completed) items=action('exec_command','stream-probe',{
            cmd:'exec pappai cli --terminal '+streamTarget+' hold',tty:true,yield_time_ms:500});
          else assert.match(output(completed),/locked/);
        } else if (!result('rpc-probe')) items=action('pappai_call','rpc-probe',{node:streamTarget,method:'greet',data:{}});
        else if (!completed) {
          assert.match(output(result('rpc-probe')),/pappai cli/);
          const cmd=streamMode==='pipe'
            ? 'printf "a\\000b" >input; pappai cli --pipe '+streamTarget+' greet <input >out 2>err; rc=$?; cmp input out && grep -qx diag err && echo stream-ok; exit $rc'
            : 'exec pappai cli --terminal '+streamTarget+' greet';
          items=action('exec_command','stream-probe',{cmd,tty:streamMode==='terminal',yield_time_ms:100});
        } else if(streamMode==='terminal' && !result('stdin-probe')) {
          const sid=/session ID (\d+)/i.exec(output(completed));
          assert.ok(sid,output(completed));
          items=action('write_stdin','stdin-probe',{session_id:Number(sid[1]),chars:'finish\n',yield_time_ms:1000});
        } else {
          const polls=request.input.filter((record:any)=>record.type==='function_call_output' &&
            record.call_id?.startsWith('stream-poll-'));
          const records=[result('stdin-probe') ?? completed,...polls];
          const payload=output(records.at(-1));
          const code=/exited with code (\d+)/i.exec(payload);
          if (code) {
            streamExit=Number(code[1]);
            streamChunks.push(records.map(output).join('').match(/stream-ok/)?.[0] ?? '');
          } else {
            const session=/session ID (\d+)/i.exec(payload);
            assert.ok(session && polls.length<10,payload);
            items=action('write_stdin','stream-poll-'+polls.length,{session_id:Number(session[1]),chars:'',yield_time_ms:1000});
          }
        }
      } catch (error) {
        providerFailure=error;
        res.writeHead(400).end('Unexpected workspace tool result');
        return;
      }
    }
    if (toolTurn) offeredTools=request.tools.map((tool:{name:string})=>tool.name);
    if(fileProbe && !request.input.some((i:any)=>i.call_id==='files-probe')){
      const patch="*** Begin Patch\n*** Update File: "+work+"/patch.txt\n@@\n-old\n+changed\n*** End Patch";
      items=[{type:'custom_tool_call',name:'exec',id:'c_files',call_id:'files-probe',status:'completed',
        input:'text(await tools.apply_patch('+JSON.stringify(patch)+')); const img=await tools.view_image({path:'+
          JSON.stringify(work+'/pixel.png')+'}); text(img.image_url?.startsWith("data:")); text({imageSave: ALL_TOOLS.some(tool=>tool.name.endsWith("save_generated_image"))});'}];
    }
    if (probeImageTools && !request.input.some((i:any)=>i.call_id==='image-tools-probe')) {
      items=[{type:'custom_tool_call',name:'exec',id:'c_image_tools',call_id:'image-tools-probe',status:'completed',
        input:'text({imageSave: ALL_TOOLS.some(tool=>tool.name.endsWith("save_generated_image"))});'}];
    }
    for (const item of request.input) if (item.type==='function_call_output') workspaceResults.set(item.call_id,JSON.stringify(item.output));
    if(fileProbe)for(const item of request.input)if(item.call_id==='files-probe' && item.output)
      workspaceResults.set(item.call_id,JSON.stringify(item.output));
    if(probeImageTools)for(const item of request.input)if(item.call_id==='image-tools-probe' && item.output)
      workspaceResults.set(item.call_id,JSON.stringify(item.output));
    const events=[{type:'response.created',response:{id}},
      ...items.map((item,output_index)=>({type:'response.output_item.done',output_index,item})),
      {type:'response.completed',response:{id,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}];
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''));
  });
  model.on('upgrade',(_req,socket)=>socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n'));
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  const port=(model.address() as {port:number}).port;
  const db=new DatabaseSync(':memory:');
  const runnerRoot=join(root,'runners');
  const service=createService({db,origin:'http://localhost',runnerRoot});
  t.after(async()=>{
    await service.close();
    db.close();
    model.closeAllConnections();
    model.close();
    await rm(root,{recursive:true,force:true});
    await rm(source,{recursive:true,force:true});
  });
  const admin=service.store.ensureAdmin('operator@example.test');
  const call=(node:string,method:string,data:unknown={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:30000});
  const profilesDir=join(root,'profiles');
  await mkdir(profilesDir,{mode:0o700});
  const config={codexExecutablePath:process.env.PAPPAI_TEST_CODEX_CLI,profilesDir,stateDir:join(root,'state'),
    modelBaseUrl:'http://127.0.0.1:'+port+'/v1'};
  const entrypoint=join(runnerRoot,'codex','fixture.mjs');
  await mkdir(join(runnerRoot,'codex'),{recursive:true,mode:0o700});
  await writeFile(entrypoint,'process.env.PAPPAI_RUNNER_CONFIG = '+JSON.stringify(JSON.stringify(config))+
    ';\nawait import('+JSON.stringify(pathToFileURL(process.env.PAPPAI_TEST_CODEX_ENTRYPOINT!).href)+');\n');
  await call('~','$.runners.add',{name:'codex',entrypoint});
  const {id:profile}=await call('~','$.children.createProfile',{name:'test profile'});
  assert.deepEqual(await call(profile,'codex.setup',{authFile}),{configured:true});
  for (const mode of ['oneShot','persistent']) {
    const {id:app}=await configuredApp(call,'~',{name:mode,profile,permissions:[],source:{manifest:{
      executors:{mode},run:{type:'codex',settings:{cwd:'/tmp',model:'gpt-5.4',features:{
        'agent.execute':{type:'method',description:'Count turns',version:'1',schema:{output:{type:'integer'}}},
        ...(mode==='persistent' && {
          'agent.getHistory':{type:'method',description:'Read conversation messages',version:'1'},
          'agent.interrupt':{type:'method',description:'Interrupt the running turn',version:'1'},
        })}}}}}});
    await call(profile,'$.profile.scope.set',{scope:[app]});
    await call(profile,'$.lifecycle.start');
    await call(app,'$.lifecycle.start');
    assert.equal(await call(app,'agent.execute',{input:'first '+mode}),turns.length);
    if (mode==='persistent') {
      persistentApp=app;
      await call(app,'$.app.restart');
      assert.equal(await call(app,'agent.execute',{input:'continue'}),3);
      assert.ok(turns[2].includes('first persistent'));
      assert.ok(!turns[2].includes('first oneShot'));
      const {messages}=await call(app,'agent.getHistory');
      assert.ok(messages.some((item:{role:string,text:string})=>item.role==='event' && item.text.includes('first persistent')));
      assert.ok(messages.some((item:{role:string,text:string})=>item.role==='assistant' && item.text.includes('"result":2')));
    }
  }
  assert.equal(turns.length,3);
  const createApp = (name:string,permissions:unknown[])=>configuredApp(call,'~',{name,profile,permissions,source:{manifest:{
    executors:{mode:'oneShot'},run:{type:'codex',settings:{cwd:'/tmp',model:'gpt-5.4',features:{
      execute:{type:'method',description:'Check visible workspace state',version:'1',schema:{output:{type:'integer'}}}}}}}}});
  toolTarget=(await createApp('inspectee',[])).id;
  const {id:inspector}=await createApp('inspector',[{node:toolTarget,methods:'$.lifecycle.get',discover:true}]);
  await call(profile,'$.profile.scope.set',{scope:[inspector]});
  await call(inspector,'$.lifecycle.start');
  assert.equal(await call(inspector,'execute',{input:'CHECK-WORKSPACE-TOOLS'}),5);
  assert.ok(['pappai_discover','pappai_help','pappai_call','pappai_publish'].every(name=>offeredTools.includes(name)));
  assert.match(workspaceResults.get('workspace_0') ?? '',/stopped/);
  assert.match(workspaceResults.get('workspace_1') ?? '',/Permission denied/);
  assert.match(workspaceResults.get('workspace_2') ?? '',/inspectee/);
  assert.match(workspaceResults.get('workspace_3') ?? '',/provides/);
  assert.ok(workspaceResults.get('workspace_4')?.includes(inspector));
  await call(profile,'$.profile.scope.set',{scope:[persistentApp]});
  await call(persistentApp,'$.lifecycle.start');
  const interrupted=assert.rejects(call(persistentApp,'agent.execute',{input:'HOLD-UNTIL-INTERRUPTED'}),/interrupted/);
  await waitingForInterrupt.promise;
  assert.deepEqual(await call(persistentApp,'agent.interrupt'),{interrupted:true});
  await interrupted;
  assert.equal(turns.length,6);
  const named = async (name:string, variant:unknown) => {
    const {id} = await configuredApp(call,'~',{name,profile,permissions:[{write:work}],
      source:{manifest:{run:{asAgent:variant}}}});
    await call(profile,'$.profile.scope.set',{scope:[id]});
    await call(id,'$.lifecycle.start');
    return id;
  };
  const namedShot = await named('named method',{executors:{mode:'oneShot'},settings:{model:'gpt-5.4',methods:{
    classify:{cwd:work,inputSchema:{type:'string'},outputSchema:{type:'integer'},instructions:'Classify the supplied string.'},
  }}});
  assert.equal(await call(namedShot,'classify','NAMED-INPUT'),7);
  const userInputs=JSON.parse(turns[6]).filter((item:any)=>item.role==='user')
    .flatMap((item:any)=>item.content).map((item:any)=>item.text);
  assert.ok(userInputs.includes(JSON.stringify('NAMED-INPUT')));
  assert.ok(turns[6].includes('PROJECT-INSTRUCTION-MARKER'));
  assert.ok(!userInputs.some((text:string)=>text?.includes('"method":"classify"')));

  const namedSession = await named('named session',{executors:{mode:'persistent'},settings:{model:'gpt-5.4',cwd:'/tmp'}});
  const sessionCreated=Promise.withResolvers<any>();
  const stopWatchingSession=service.controller.connectUser(admin.id,item=>{
    if (item.from===namedSession && item.event==='agent.session.updated') sessionCreated.resolve(item.data);
    return true;
  });
  const sent=await call(namedSession,'agent.sendMessage',{input:'NAMED-SESSION-MESSAGE'});
  try {
    await firstSessionRequest.promise;
    const {previous,current}=await sessionCreated.promise;
    assert.equal(previous,null);
    assert.ok(Date.parse(current.startedAt)>0);
    assert.equal(current.sizeBytes,null);
    assert.deepEqual(await call(namedSession,'agent.session.get'),current);
    assert.equal((await call(namedSession,'agent.status.get')).status,'working');
  } finally {
    stopWatchingSession();
    releaseFirstSessionResponse.resolve();
  }
  assert.equal(sent.accepted,true);
  assert.equal(typeof sent.messageId,'string');
  let replies;
  for (let i=0;i<400;i++) {
    const history=await call(namedSession,'agent.getHistory');
    if (history.messages.some((m:any)=>m.role==='assistant')) {
      const message=history.messages.find((m:any)=>m.id===sent.messageId);
      assert.equal(message.role,'user');
      assert.equal(message.sender,admin.id);
      assert.equal(message.text,'NAMED-SESSION-MESSAGE');
      replies=await call(namedSession,'agent.getHistory',{after:sent.messageId});
      break;
    }
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(replies?.messages[0]?.role,'assistant');
  const previous=await call(namedSession,'agent.getHistory',{before:replies.messages[0].id,limit:1});
  assert.equal(previous.messages[0]?.id,sent.messageId);
  let firstSession=await call(namedSession,'agent.session.get');
  for (let i=0;i<200 && !(firstSession?.sizeBytes>0);i++) {
    await new Promise(resolve=>setTimeout(resolve,25));
    firstSession=await call(namedSession,'agent.session.get');
  }
  assert.equal(typeof firstSession?.sessionId,'string');
  assert.ok(firstSession.sizeBytes>0);
  assert.ok(Date.parse(firstSession.startedAt)>0);
  assert.equal(service.controller.help(admin.id,{node:namedShot,features:'agent.model.get'})['agent.model.get'],undefined);
  assert.deepEqual(await call(namedSession,'agent.model.get'),{model:'gpt-5.4',effort:null});
  const {models}=await call(namedSession,'agent.model.list');
  const choice=models.find(candidate=>candidate.id==='gpt-6.2-sol');
  assert.ok(choice?.efforts?.includes('medium'));
  const pair={model:choice.id,effort:'medium'};
  const updates:unknown[]=[];
  const disconnect=service.controller.connectUser(admin.id,item=>{
    if (item.from===namedSession && item.event==='agent.model.updated') updates.push(item.data);
    return true;
  });
  t.after(disconnect);
  await call(namedSession,'agent.sendMessage',{input:'HOLD-MODEL-CHANGE'});
  await heldModelRequest.promise;
  try {
    assert.equal(modelRequests.at(-1)?.model,'gpt-5.4');
    assert.deepEqual(await call(namedSession,'agent.model.set',pair),pair);
    await assert.rejects(call(namedSession,'agent.model.set',{effort:'unsupported'}),/effort/i);
    assert.deepEqual(await call(namedSession,'agent.model.get'),pair);
    const steered=await call(namedSession,'agent.sendMessage',{input:'STEER-OLD-MODEL'});
    for (let i=0;i<120 && !(await call(namedSession,'agent.getHistory')).messages.some(m=>m.id===steered.messageId);i++)
      await new Promise(resolve=>setTimeout(resolve,25));
    assert.ok((await call(namedSession,'agent.getHistory')).messages.some(m=>m.id===steered.messageId));
  } finally { releaseModelResponse.resolve(); }
  assert.deepEqual(updates,[{previous:{model:'gpt-5.4',effort:null},current:pair,changed:['model','effort']}]);
  for (let i=0;i<200 && (await call(namedSession,'agent.status.get')).status!=='idle';i++)
    await new Promise(resolve=>setTimeout(resolve,25));
  const marker='NEW-MODEL-TURN-'+firstSession.sessionId;
  await call(namedSession,'agent.sendMessage',{input:marker});
  for (let i=0;i<200 && !modelRequests.some(turn=>turn.input.includes(marker));i++)
    await new Promise(resolve=>setTimeout(resolve,25));
  const newTurn=modelRequests.find(turn=>turn.input.includes(marker));
  assert.equal(newTurn?.model,pair.model);
  assert.equal(newTurn?.effort,pair.effort);
  assert.equal((await call(namedSession,'agent.session.get'))?.sessionId,firstSession.sessionId);
  assert.deepEqual(await call(namedSession,'agent.session.clear'),{accepted:true});
  for (let i=0;i<200 && await call(namedSession,'agent.session.get');i++)
    await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(await call(namedSession,'agent.session.get'),null);
  assert.deepEqual(await call(namedSession,'agent.model.get'),pair);
  assert.deepEqual((await call(namedSession,'agent.getHistory')).messages,[]);
  const replacement=await call(namedSession,'agent.sendMessage',{input:'AFTER-SESSION-CLEAR'});
  for (let i=0;i<400 && !(await call(namedSession,'agent.getHistory')).messages.some(m=>m.role==='assistant');i++)
    await new Promise(resolve=>setTimeout(resolve,25));
  const nextSession=await call(namedSession,'agent.session.get');
  assert.notEqual(nextSession?.sessionId,firstSession.sessionId);
  assert.ok((await call(namedSession,'agent.getHistory')).messages.some(m=>m.id===replacement.messageId));
  for (const [app,method,data] of [[namedSession,'agent.sendMessage',{input:'VERIFY-APP-SHELL'}],
    [namedShot,'classify','VERIFY-APP-SHELL']] as const) {
    workspaceResults.delete('shell-probe');
    await call(profile,'$.profile.scope.set',{scope:[app]});
    await call(app,'$.lifecycle.start');
    await call(app,method,data);
    for (let i=0;i<400 && !workspaceResults.has('shell-probe');i++) await new Promise(done=>setTimeout(done,50));
    assert.ok(workspaceResults.get('shell-probe')?.includes(app===namedSession ? '/tmp' : work));
    assert.match(workspaceResults.get('shell-probe') ?? '',/isolated/);
  }
  const lock=join(work,'active.lock');
  const {id:target}=await configuredApp(call,'~',{name:'stream destination',permissions:[{write:work}],source:{manifest:{
    executors:{mode:'oneShot'},run:{type:'process',settings:{command:'/bin/true',cwd:'/tmp',features:{
      greet:{type:'method',version:'1',description:'Print a greeting',terminal:true,pipe:true,
        command:{command:'/bin/sh',cwd:work,args:['-c','echo invoked >>greet-count; if test -t 0; then read value; test "$value" = finish && echo stream-ok; else cat; echo diag >&2; fi; exit 7']}},
      hold:{type:'method',version:'1',description:'Hold a lock until stopped',terminal:true,
        command:{command:'python3',args:['-c','import sys,fcntl,time; f=open(sys.argv[1],"w"); fcntl.flock(f,fcntl.LOCK_EX); print("locked",flush=True); time.sleep(120)',lock]}},
    }}},
  }}});
  streamTarget=target;
  await call(target,'$.lifecycle.start');
  await call(namedShot,'$.permissions.set',{permissions:[{node:target,methods:['greet','hold']},{write:work}]});
  await call(profile,'$.profile.scope.set',{scope:[namedShot]});
  await call(namedShot,'$.lifecycle.start');
  for (const mode of ['pipe','terminal']) {
    streamMode=mode;
    streamExit=undefined;
    streamChunks.length=0;
    try { await call(namedShot,'classify','READ-'+mode); }
    catch (error) { throw providerFailure ?? error; }
    assert.equal(streamExit,7);
    assert.equal(streamChunks.join('').trim(),'stream-ok');
  }
  streamMode='hold';
  assert.equal(await readFile(join(work,'greet-count'),'utf8'),'invoked\ninvoked\n');
  try {await call(namedShot,'classify','FINISH-WITH-ACTIVE-CLI');} catch(error){throw providerFailure ?? error;}
  // The one-shot executor exits with a live terminal session. Its broker must
  // terminate the target's process and release the lock without user input.
  await promisify(execFile)('python3',['-c','import sys,fcntl; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX)',lock],{timeout:10000});
  streamMode='';
  await writeFile(join(work,'patch.txt'),'old\n');
  await writeFile(join(work,'pixel.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAALSURBVBhXY2BABwAAEgABp3qZbgAAAABJRU5ErkJggg==','base64'));
  await mkdir(join(work,'.agents/skills/probe-skill'),{recursive:true});
  await writeFile(join(work,'.agents/skills/probe-skill/SKILL.md'),'---\nname: probe-skill\ndescription: Project-specific fixture skill.\n---\n');
  const fileApp=await named('native tools',{executors:{mode:'oneShot'},settings:{model:'gpt-6.2-sol',methods:{
    files:{cwd:work,imagegen:true},noImages:{cwd:work},
  }}});
  fileProbe=true;
  await call(fileApp,'files',{});
  assert.equal(await readFile(join(work,'patch.txt'),'utf8'),'changed\n');
  assert.match(workspaceResults.get('files-probe') ?? '',/true/);
  assert.match(workspaceResults.get('files-probe') ?? '',/imageSave[^a-z]*true/);
  assert.ok(turns.at(-1)!.includes('probe-skill'));
  fileProbe=false;
  probeImageTools=true;
  await call(fileApp,'noImages',{});
  assert.match(workspaceResults.get('image-tools-probe') ?? '',/imageSave[^a-z]*false/);
  probeImageTools=false;
  const {id:instance}=await configuredApp(call,'~',{name:'instance',profile,permissions:null,source:{manifest:{
    instance:{settings:{model:'gpt-5.4',cwd:'/tmp',
      features:{classify:{type:'method',version:'1',description:'Classify the request',schema:{output:{type:'integer'}}}},
      triggers:[{method:'classify',run:{}},{node:'~',events:'native.check',session:{from:'parameters',select:'/data/session'}}],
    }},
  }}});
  await call(instance,'$.app.runnerConfiguration.set',{configuration:'instance',runner:'codex'});
  await call(profile,'$.profile.scope.set',{scope:[instance]});
  await call(instance,'$.lifecycle.start');
  await call(instance,'agent.session.sendMessage',{session:'alice',input:'HELLO-NAMED-SESSION'});
  service.controller.emitSystem('~','native.check',{session:'bob'},instance);
  const classification=await call(instance,'classify','ONE-SHOT-INSTANCE');
  assert.equal(classification,turns.findIndex(turn=>turn.includes('ONE-SHOT-INSTANCE'))+1);
  assert.deepEqual(await call(instance,'agent.session.list'),{sessions:['alice','bob']});
  for (const [session,marker] of [['alice','HELLO-NAMED-SESSION'],['bob','native.check']]) {
    let history:any;
    for (let count=0;count<200;count++) {
      history=await call(instance,'agent.session.getHistory',{session});
      if (history.messages.some((item:any)=>item.role==='assistant')) break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.ok(history.messages.some((item:any)=>item.text.includes(marker)));
    assert.ok(history.messages.some((item:any)=>item.role==='assistant'));
  }
  await call(instance,'$.app.restart');
  assert.deepEqual(await call(instance,'agent.session.list'),{sessions:['alice','bob']});
  assert.deepEqual(await call(instance,'agent.session.delete',{session:'bob'}),{accepted:true});
  assert.deepEqual(await call(instance,'agent.session.list'),{sessions:['alice']});
  await call(profile,'$.profile.scope.set',{scope:[instance,namedSession]});
  await call(namedSession,'$.lifecycle.stop');
  await call(namedSession,'$.app.manifest.set',{source:{manifest:{
    asAgent:{settings:{model:'gpt-5.4',cwd:'/tmp'}},
  }}});
  await call(namedSession,'$.lifecycle.start');
  assert.deepEqual(await call(namedSession,'agent.session.list'),{sessions:['default']});
  const migrated=await call(namedSession,'agent.session.get',{session:'default'});
  assert.equal(migrated.sessionId,nextSession.sessionId);
  const migratedHistory=await call(namedSession,'agent.session.getHistory',{session:'default'});
  assert.ok(migratedHistory.messages.some(item=>item.id===replacement.messageId));
  assert.deepEqual(await call(profile,'codex.remove'),{configured:false});
});
