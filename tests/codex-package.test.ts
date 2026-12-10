import {configuredApp} from './configured-app.mjs';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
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
  timeout:300_000,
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
  const providerEvents=new EventEmitter();
  let nextModelMarker:string|undefined;
  const firstSessionRequest=Promise.withResolvers<void>();
  const releaseFirstSessionResponse=Promise.withResolvers<void>();
  let holdingFirstSession=false;
  const heldModelRequest=Promise.withResolvers<void>();
  const releaseModelResponse=Promise.withResolvers<void>();
  let holdingModelTurn=false;
  const releaseEventBatch=Promise.withResolvers<void>();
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
    const observation={model:request.model,effort:request.reasoning?.effort,input:turns.at(-1)!};
    modelRequests.push(observation);
    const prepareEventBatch=observation.input.includes('HOLD-EVENT-BATCH');
    const subscriptionResult=request.input.find((item:any)=>
      item.type==='function_call_output' && item.call_id==='event-subscription-setup');
    if (nextModelMarker && observation.input.includes(nextModelMarker)) providerEvents.emit('nextModelRequest',observation);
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
    if (prepareEventBatch && subscriptionResult) {
      providerEvents.emit('eventBatchTurn');
      await releaseEventBatch.promise;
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
    if (prepareEventBatch && !subscriptionResult) {
      items=[{type:'function_call',name:'sessionSubscriptions',call_id:'event-subscription-setup',
        id:'fc_event_subscription',status:'completed',arguments:JSON.stringify({operation:'create',name:'personal-checks',
          subscription:{node:streamTarget,events:'native.check',instruction:'Summarize the check.'}})}];
    }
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
  const call=async (node:string,method:string,data:unknown={})=>{
    try { return await service.controller.call(admin.id,{node,method,data,timeoutMs:30000}); }
    catch (error) { throw Error(`${method}: ${(error as Error).message}`,{cause:error}); }
  };
  const sessionCall=(app:string,method:string,data:object={})=>call(app,'agent.session.'+method,{session:'main',...data});
  const waitFor=async <T>(read:()=>Promise<T>,ready:(value:T)=>boolean,attempts=400)=>{
    for (let attempt=0;attempt<attempts;attempt++) {
      const value=await read();
      if (ready(value)) return value;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    throw Error('Timed out waiting for the Codex fixture');
  };
  const modelEventInputs=(start:number)=>turns.slice(start).flatMap(turn=>JSON.parse(turn)
    .filter((item:any)=>item.role==='user').flatMap((item:any)=>item.content).flatMap(({text}:any)=>{
      try {
        const parsed=JSON.parse(text);
        return Array.isArray(parsed?.events) ? [parsed] : [];
      } catch { return []; }
    }));
  const executeFeature=(description:string,input?:unknown)=>({type:'method',description,version:'1',
    schema:{...(input!==undefined && {input}),output:{type:'integer'}}});
  const waitIdle=(app:string,attempts?:number)=>waitFor(()=>call(app,'$.app.executors.get'),({snapshot})=>
    snapshot?.active===0 && snapshot?.slots?.busy===0 && snapshot?.queue?.pending===0,attempts);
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
  const createApp = (name:string,permissions:unknown[])=>configuredApp(call,'~',{name,profile,permissions,source:{manifest:{
    main:{settings:{model:'gpt-5.4',cwd:'/tmp',features:{execute:executeFeature('Execute a request')},
      triggers:[{method:'execute',run:{}}]}},
  }}});
  const {id:oneShot}=await createApp('one-shot',[]);
  const {schema}=await call(oneShot,'$.app.manifest.getSettingsSchema',{runner:'codex'});
  assert.ok(schema.properties.triggers);
  assert.equal(schema.properties.settings,undefined);
  const oneShotContract=service.controller.help(admin.id,{node:oneShot,features:true,schema:true});
  assert.deepEqual(oneShotContract.execute?.schema?.output,{type:'integer'});
  assert.ok(!oneShotContract.execute?.pipe && !oneShotContract.execute?.terminal);
  assert.ok(oneShotContract['$.app.stderr']?.pipe);
  assert.ok(oneShotContract['$.app.manifest.getSettingsSchema']);
  assert.equal(oneShotContract['$.app.manifest.getSchema'],undefined);
  assert.equal(oneShotContract['$.app.executors.stderr'],undefined);
  assert.deepEqual(await call(oneShot,'$.app.executors.get'),{snapshot:null});
  await call(profile,'$.profile.scope.set',{scope:[oneShot]});
  await call(profile,'$.lifecycle.start');
  await call(oneShot,'$.lifecycle.start');
  assert.deepEqual(await call(oneShot,'$.app.executors.get'),{
    snapshot:{active:0,slots:{busy:0,limit:10},queue:{pending:0,limit:100},restarting:false},
  });
  assert.equal(await call(oneShot,'execute',{input:'first oneShot'}),1);
  const persistent=await configuredApp(call,'~',{name:'persistent',profile,permissions:[],source:{manifest:{
    main:{settings:{model:'gpt-5.4',cwd:'/tmp',maxConcurrentTurns:10}},
  }}});
  persistentApp=persistent.id;
  await call(profile,'$.profile.scope.set',{scope:[persistentApp]});
  await call(persistentApp,'$.lifecycle.start');
  await sessionCall(persistentApp,'sendMessage',{input:'first persistent'});
  await waitIdle(persistentApp);
  const initialHistory=await sessionCall(persistentApp,'getHistory');
  assert.ok(initialHistory.messages.some(item=>item.role==='assistant' && item.text.includes('"result":2')));
  await call(persistentApp,'$.app.restart');
  await sessionCall(persistentApp,'sendMessage',{input:'continue'});
  await waitIdle(persistentApp);
  const {messages}=await sessionCall(persistentApp,'getHistory');
  assert.ok(messages.some(item=>item.role==='assistant' && item.text.includes('"result":3')));
  assert.ok(messages.some(item=>item.role==='user' && item.text.includes('first persistent')));
  assert.ok(turns[2].includes('first persistent'));
  assert.ok(!turns[2].includes('first oneShot'));
  assert.equal(turns.length,3);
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
  assert.equal((await sessionCall(persistentApp,'sendMessage',{input:'HOLD-UNTIL-INTERRUPTED'})).accepted,true);
  await waitingForInterrupt.promise;
  assert.deepEqual(await sessionCall(persistentApp,'interrupt'),{interrupted:true});
  await waitFor(()=>sessionCall(persistentApp,'status.get'),result=>result.status==='idle');
  assert.equal(turns.length,6);
  const named = async (name:string, variant:unknown) => {
    const {id} = await configuredApp(call,'~',{name,profile,permissions:[{write:work}],
      source:{manifest:{asAgent:variant}}});
    await call(id,'$.app.runnerConfiguration.set',{configuration:'asAgent',runner:'codex'});
    await call(profile,'$.profile.scope.set',{scope:[id]});
    await call(id,'$.lifecycle.start');
    return id;
  };
  const namedShot = await named('named method',{settings:{model:'gpt-5.4',cwd:work,
    features:{classify:executeFeature('Classify the supplied string.',{type:'string'})},
    triggers:[{method:'classify',run:{instructions:'Classify the supplied string.'}}],
  }});
  assert.equal(await call(namedShot,'classify','NAMED-INPUT'),7);
  const userInputs=JSON.parse(turns[6]).filter((item:any)=>item.role==='user')
    .flatMap((item:any)=>item.content).map((item:any)=>item.text);
  assert.ok(userInputs.includes(JSON.stringify('NAMED-INPUT')));
  assert.ok(turns[6].includes('PROJECT-INSTRUCTION-MARKER'));

  const namedSession = await named('named session',{settings:{model:'gpt-5.4',cwd:'/tmp'}});
  const sessionCreated=Promise.withResolvers<any>();
  const stopWatchingSession=service.controller.connectUser(admin.id,item=>{
    if (item.from===namedSession && item.event==='agent.session.updated') sessionCreated.resolve(item.data);
    return true;
  });
  const sent=await sessionCall(namedSession,'sendMessage',{input:'NAMED-SESSION-MESSAGE'});
  try {
    await firstSessionRequest.promise;
    const {previous,current,session}=await sessionCreated.promise;
    assert.equal(session,'main');
    assert.equal(previous,null);
    assert.ok(Date.parse(current.startedAt)>0);
    assert.equal(current.sizeBytes,null);
    assert.deepEqual(await sessionCall(namedSession,'get'),current);
    assert.equal((await sessionCall(namedSession,'status.get')).status,'working');
  } finally {
    stopWatchingSession();
    releaseFirstSessionResponse.resolve();
  }
  assert.equal(sent.accepted,true);
  assert.equal(typeof sent.messageId,'string');
  let replies;
  for (let i=0;i<400;i++) {
    const history=await sessionCall(namedSession,'getHistory');
    if (history.messages.some((m:any)=>m.role==='assistant')) {
      const message=history.messages.find((m:any)=>m.id===sent.messageId);
      assert.equal(message.role,'user');
      assert.equal(message.sender,admin.id);
      assert.equal(message.text,'NAMED-SESSION-MESSAGE');
      replies=await sessionCall(namedSession,'getHistory',{after:sent.messageId});
      break;
    }
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(replies?.messages[0]?.role,'assistant');
  const previous=await sessionCall(namedSession,'getHistory',{before:replies.messages[0].id,limit:1});
  assert.equal(previous.messages[0]?.id,sent.messageId);
  let firstSession=await sessionCall(namedSession,'get');
  for (let i=0;i<200 && !(firstSession?.sizeBytes>0);i++) {
    await new Promise(resolve=>setTimeout(resolve,25));
    firstSession=await sessionCall(namedSession,'get');
  }
  assert.equal(typeof firstSession?.sessionId,'string');
  assert.ok(firstSession.sizeBytes>0);
  assert.ok(Date.parse(firstSession.startedAt)>0);
  assert.equal(service.controller.help(admin.id,{node:namedShot,features:'agent.model.get'})['agent.model.get'].type,'method');
  const initialPair={model:'gpt-5.4',effort:null};
  assert.deepEqual(await call(namedSession,'agent.model.get'),initialPair);
  assert.deepEqual(await sessionCall(namedSession,'model.get'),initialPair);
  const {models}=await call(namedSession,'agent.model.list');
  const choice=models.find(candidate=>candidate.id==='gpt-6.2-sol');
  assert.ok(choice?.efforts?.includes('medium'));
  const pair={model:choice.id,effort:'medium'};
  assert.ok(choice.efforts.includes('high'));
  const sessionPair={model:choice.id,effort:'high'};
  const updates:unknown[]=[];
  const disconnect=service.controller.connectUser(admin.id,item=>{
    if (item.from===namedSession && ['agent.model.updated','agent.session.model.updated'].includes(item.event))
      updates.push(item.data);
    return true;
  });
  t.after(disconnect);
  await sessionCall(namedSession,'sendMessage',{input:'HOLD-MODEL-CHANGE'});
  await heldModelRequest.promise;
  try {
    assert.equal(modelRequests.at(-1)?.model,'gpt-5.4');
    assert.deepEqual(await call(namedSession,'agent.model.set',pair),pair);
    await assert.rejects(call(namedSession,'agent.model.set',{effort:'unsupported'}),/effort/i);
    assert.deepEqual(await call(namedSession,'agent.model.get'),pair);
    assert.deepEqual(await sessionCall(namedSession,'model.get'),initialPair);
    assert.deepEqual(await sessionCall(namedSession,'model.set',sessionPair),sessionPair);
    const steered=await sessionCall(namedSession,'sendMessage',{input:'STEER-OLD-MODEL'});
    for (let i=0;i<120 && !(await sessionCall(namedSession,'getHistory')).messages.some(m=>m.id===steered.messageId);i++)
      await new Promise(resolve=>setTimeout(resolve,25));
    assert.ok((await sessionCall(namedSession,'getHistory')).messages.some(m=>m.id===steered.messageId));
  } finally { releaseModelResponse.resolve(); }
  assert.deepEqual(updates,[
    {previous:initialPair,current:pair,changed:['model','effort']},
    {session:'main',previous:initialPair,current:sessionPair,changed:['model','effort']},
  ]);
  await waitIdle(namedSession);
  nextModelMarker='NEW-MODEL-TURN-'+firstSession.sessionId;
  // The HTTP-only fixture intentionally declines WebSocket upgrades. With the
  // network isolated, a fresh worker can take several seconds to fall back.
  const nextModelRequest=once(providerEvents,'nextModelRequest',{signal:AbortSignal.timeout(30_000)});
  nextModelRequest.catch(()=>{});
  await sessionCall(namedSession,'sendMessage',{input:nextModelMarker});
  const [newTurn]=await nextModelRequest;
  assert.equal(newTurn.model,sessionPair.model);
  assert.equal(newTurn.effort,sessionPair.effort);
  assert.equal((await sessionCall(namedSession,'get'))?.sessionId,firstSession.sessionId);
  assert.deepEqual(await sessionCall(namedSession,'clear'),{accepted:true});
  for (let i=0;i<200 && await sessionCall(namedSession,'get');i++)
    await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(await sessionCall(namedSession,'get'),null);
  assert.deepEqual(await call(namedSession,'agent.model.get'),pair);
  assert.deepEqual(await sessionCall(namedSession,'model.get'),sessionPair);
  assert.deepEqual((await sessionCall(namedSession,'getHistory')).messages,[]);
  const replacement=await sessionCall(namedSession,'sendMessage',{input:'AFTER-SESSION-CLEAR'});
  for (let i=0;i<400 && !(await sessionCall(namedSession,'getHistory')).messages.some(m=>m.role==='assistant');i++)
    await new Promise(resolve=>setTimeout(resolve,25));
  const nextSession=await sessionCall(namedSession,'get');
  assert.notEqual(nextSession?.sessionId,firstSession.sessionId);
  assert.ok((await sessionCall(namedSession,'getHistory')).messages.some(m=>m.id===replacement.messageId));
  await sessionCall(namedSession,'sendMessage',{session:'new-model-default',input:'START-NEW-SESSION'});
  assert.deepEqual(await sessionCall(namedSession,'model.get',{session:'new-model-default'}),pair);
  await waitIdle(namedSession);
  assert.deepEqual(await sessionCall(namedSession,'delete',{session:'new-model-default'}),{accepted:true});
  for (const [app,method,data] of [[namedSession,'agent.session.sendMessage',{session:'main',input:'VERIFY-APP-SHELL'}],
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
    main:{settings:{cwd:work,features:{
      greet:{type:'method',version:'1',description:'Print a greeting',terminal:true,pipe:true},
      hold:{type:'method',version:'1',description:'Hold a lock until stopped',terminal:true},
      'native.check':{type:'event',version:'1',description:'Queue an application event'},
      'native.oneShot':{type:'event',version:'1',description:'Run an isolated application event'},
    },triggers:[
      {method:'greet',response:'stdio',run:{command:'/bin/sh',args:['-c','echo invoked >>greet-count; if test -t 0; then read value; test "$value" = finish && echo stream-ok; else cat; echo diag >&2; fi; exit 7']}},
      {method:'hold',response:'stdio',run:{command:'python3',args:['-c','import sys,fcntl,time; f=open(sys.argv[1],"w"); fcntl.flock(f,fcntl.LOCK_EX); print("locked",flush=True); time.sleep(120)',lock]}},
    ]}},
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
  const fileApp=await named('native tools',{settings:{model:'gpt-6.2-sol',cwd:work,features:{
    files:executeFeature('Inspect workspace files'),noImages:executeFeature('Inspect tools without images'),
  },triggers:[{method:'files',run:{imagegen:true}},{method:'noImages',run:{}}],
  }});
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
    instance:{settings:{model:'gpt-5.4',cwd:'/tmp',maxConcurrentTurns:1,
      features:{classify:{type:'method',version:'1',description:'Classify the request',schema:{output:{type:'integer'}}}},
      subscriptions:{checks:{node:target,events:'native.check'}},
      triggers:[
        {method:'classify',run:{}},
        {node:target,events:'native.check',session:{from:'parameters',select:'/data/session'},
          track:{key:{from:'parameters',select:'/data/key'},absent:'enqueue',pending:'replace'},
          batch:{key:'checks'}},
        {node:target,events:'native.oneShot',run:{}},
      ],
    }},
  }}});
  await call(instance,'$.app.runnerConfiguration.set',{configuration:'instance',runner:'codex'});
  await call(profile,'$.profile.scope.set',{scope:[instance]});
  await call(instance,'$.lifecycle.start');
  const classification=await call(instance,'classify','ONE-SHOT-INSTANCE');
  assert.equal(classification,turns.findIndex(turn=>turn.includes('ONE-SHOT-INSTANCE'))+1);
  const eventTurnsStart=turns.length;
  const publish=(event:string,data:unknown)=>service.controller.publish(target,{event,data,to:instance,version:'1'});
  const eventBatchTurn=once(providerEvents,'eventBatchTurn',{signal:AbortSignal.timeout(30_000)});
  eventBatchTurn.catch(()=>{});
  try {
    await call(instance,'agent.session.sendMessage',{session:'bob',input:'HOLD-EVENT-BATCH'});
    await eventBatchTurn;
    // Keep the only worker occupied until controller dispatch has filled the pending queue.
    publish('native.check',{session:'bob',key:'one',text:'original'});
    publish('native.check',{session:'bob',key:'two',text:'second'});
    publish('native.check',{session:'bob',key:'one',text:'replacement'});
    publish('native.oneShot',{text:'isolated'});
    await waitFor(()=>call(instance,'$.app.executors.get'),({snapshot})=>
      snapshot?.slots?.busy===1 && snapshot?.queue?.pending===3);
  } finally { releaseEventBatch.resolve(); }
  await call(instance,'agent.session.sendMessage',{session:'alice',input:'HELLO-NAMED-SESSION'});
  // The queued batch, independent event and second session use the slot in turn.
  await waitIdle(instance,2_000);
  const eventInputs=modelEventInputs(eventTurnsStart);
  const batch=eventInputs.find(input=>input.events[0]?.event==='native.check');
  const oneShotInput=eventInputs.find(input=>input.events[0]?.event==='native.oneShot');
  assert.ok(batch);
  assert.ok(oneShotInput);
  assert.deepEqual(batch.subscriptionReasons,{'personal-checks':'Summarize the check.'});
  assert.deepEqual(oneShotInput.subscriptionReasons,{});
  const eventRecords=(input:any)=>input.events.map(({messageId,...record}:any)=>{
    assert.equal(typeof messageId,'string');
    assert.ok(messageId.length);
    return record;
  });
  assert.deepEqual(eventRecords(batch),[
    {from:target,event:'native.check',data:{session:'bob',key:'one',text:'replacement'},subscriptionIds:['personal-checks']},
    {from:target,event:'native.check',data:{session:'bob',key:'two',text:'second'},subscriptionIds:['personal-checks']},
  ]);
  assert.deepEqual(eventRecords(oneShotInput),[
    {from:target,event:'native.oneShot',data:{text:'isolated'},subscriptionIds:[]},
  ]);
  const {messages:eventHistory}=await sessionCall(instance,'getHistory',{session:'bob'});
  assert.deepEqual(eventHistory.filter(item=>item.role==='event').map(item=>item.id),
    batch.events.map((record:any)=>record.messageId));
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
  assert.deepEqual(await call(namedSession,'agent.session.list'),{sessions:['main']});
  assert.equal(await call(namedSession,'agent.session.get',{session:'default'}),null);
  assert.equal((await sessionCall(namedSession,'get')).sessionId,nextSession.sessionId);
  const restoredHistory=await sessionCall(namedSession,'getHistory');
  assert.ok(restoredHistory.messages.some(item=>item.id===replacement.messageId));
  assert.deepEqual(await call(profile,'codex.remove'),{configured:false});
});
