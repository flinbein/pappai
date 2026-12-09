import assert from 'node:assert/strict';

// The model fixture runs inside the disposable controller container alongside the real CLI.
async function serveModel() {
  const {createServer} = await import('node:http');
  const model = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer panel-test-only') return res.writeHead(401).end();
    const received = JSON.parse(Buffer.concat(chunks).toString());
    const input = JSON.stringify(received.input);
    const text = input.includes('terminal greeting') ? 'TUI_FIXTURE_OK' : input.includes('second greeting') ? 'second reply' :
      input.includes('panel greeting') ? 'panel reply' : 'unexpected input';
    const item = {type:'message',role:'assistant',status:'completed',id:'msg1',content:[{type:'output_text',text,annotations:[]}]};
    const response={id:'resp_panel',object:'response',model:received.model,created_at:1};
    const events = [{type:'response.created',response:{...response,status:'in_progress',output:[]}},
      {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
      {type:'response.content_part.added',item_id:item.id,output_index:0,content_index:0,part:{...item.content[0],text:''}},
      {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:text},
      {type:'response.output_text.done',item_id:item.id,output_index:0,content_index:0,text},
      {type:'response.content_part.done',item_id:item.id,output_index:0,content_index:0,part:item.content[0]},
      {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response:{...response,status:'completed',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}];
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(events.map(e => 'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''));
  });
  model.on('upgrade', (_req,socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n'));
  model.listen(19871,'127.0.0.1');
}

// A registry scoped to the test package serves a real tarball entirely inside the
// disposable controller. Its entrypoint can also adapt the optional mounted CLI.
export async function exerciseRunnerInstaller(page, exec, detached, codex, captureTerminalOutput) {
  const name = codex ? 'codex' : 'probe';
  const pkg = '@panel-test/pappai-runner-' + name;
  const dir = '/tmp/panel-registry';
  const source = codex
    ? 'process.env.PAPPAI_RUNNER_CONFIG = ' + JSON.stringify(JSON.stringify({
      profilesDir:'/run/pappai/private/profiles', stateDir:'/run/pappai/private/state',
      codexExecutablePath:'/code-dist/bin/codex', modelBaseUrl:'http://127.0.0.1:19871/v1',
    })) + ';\n' +
      'import {existsSync,symlinkSync} from "node:fs"; const deps=new URL("./runner/node_modules",import.meta.url); ' +
      'if (!existsSync(deps)) symlinkSync("/installed/node_modules",deps); await import("./runner/src/index.mjs");'
    : `process.on('message', ({type, id, method, data}) => {
        if (type === 'close') process.disconnect();
        if (type === 'runnerCall') {
          const result = method === '@cli.prepare' ? {files:[],argv:['/bin/echo','probe.verify']} : {echo:data.value};
          process.send({type:'runnerReply',payload:{id,result}});
        }
      });
      process.send({type:'runnerReady',payload:{methods:{echo:{description:'Echo the supplied value'}},
        profileTerminalMethods:{verify:{description:'Interactive fixture',schema:{input:{type:'object',additionalProperties:false}}}}}});`;
  const registry = 'http://127.0.0.1:19872';
  exec('mkdir','-p',dir+'/package',dir+'/@panel-test');
  const write = (file, content) => exec('node','-e',"require('fs').writeFileSync(process.argv[1],process.argv[2])",file,content);
  const manifest = {name:pkg,version:'1.0.0',main:'fixture.mjs'};
  write(dir+'/package/package.json',JSON.stringify(manifest));
  write(dir+'/package/fixture.mjs',source);
  if (codex) {
    exec('mkdir','-p',dir+'/package/runner');
    exec('cp','-a','/installed/node_modules/@flinbein/pappai-runner-codex/.',dir+'/package/runner/');
  }
  exec('tar','czf',dir+'/fixture.tgz','-C',dir,'package');
  write(dir+'/'+pkg,JSON.stringify({name:pkg,'dist-tags':{latest:'1.0.0'},
    versions:{'1.0.0':{...manifest,dist:{tarball:registry+'/fixture.tgz'}}}}));
  write('/root/.npmrc','@panel-test:registry='+registry+'/\n');
  detached('python3','-m','http.server','19872','--bind','127.0.0.1','--directory',dir);

  await page.locator('[data-node="~"]').click();
  await page.locator('#show-runners').click();
  await page.waitForURL('**/nodes/~/runners');
  await page.locator('#runner-source').fill(pkg+'@1.0.0');
  assert.equal(await page.locator('#runner-name').inputValue(), name);
  let terminalOutput = '';
  captureTerminalOutput((payload,binary) => {
    if (binary) terminalOutput = (terminalOutput + payload.toString()).slice(-4000);
  });
  await page.locator('#register-runner [type="submit"]').click();
  await page.locator('[aria-label="Installer terminal"] .xterm').waitFor();
  await page.waitForFunction(() => {
    const status = document.querySelector('#runner-status')?.textContent;
    return status?.includes('registered.') || !!document.querySelector('#runner-error')?.textContent;
  }, null, {timeout:60_000});
  assert.equal(await page.locator('#runner-error').textContent(), '', 'Installer PTY: ' + JSON.stringify(terminalOutput));
  assert.equal(await page.locator('#runner-status').textContent(), name+' registered.');
  assert.match(terminalOutput, /\r?\nPAPPAI_RESULT /);
  const entrypoint = await page.locator('#runner-installer code').textContent();
  assert.ok(entrypoint.startsWith('/run/pappai/private/runners/'+name+'/releases/'));
  exec('test','-f',entrypoint);
  const method = 'runners.'+name+'.'+(codex ? 'getVersion' : 'echo');
  if (codex) await page.getByRole('link',{name:'Check CLI status'}).click();
  else await page.goto(new URL('/nodes/~/features/'+encodeURIComponent(method),page.url()).href);
  await page.locator('#method-call').waitFor();
  const raw=page.locator('#method-call').getByRole('button',{name:'JSON',exact:true});
  if (await raw.count()) await raw.click();
  const argumentsInput=page.locator('#arguments');
  if (!codex || await argumentsInput.count()) await argumentsInput.fill(JSON.stringify(codex ? {} : {value:'terminal release'}));
  await page.locator('#method-call [type="submit"]').click();
  await page.locator('#method-result').filter({hasText:codex ? 'configured' : 'terminal release'}).waitFor();
  let result = JSON.parse(await page.locator('#method-result').textContent());
  if (codex) {
    for (let count=0;count<120 && ['installing','loading'].includes(result.status);count++) {
      await new Promise(resolve=>setTimeout(resolve,250));
      result=JSON.parse(exec('pappai','call','~',method,'{}'));
    }
    assert.equal(result.status, 'ready');
    assert.match(result.version, /^\d+\.\d+\.\d+$/);
  } else assert.deepEqual(result,{echo:'terminal release'});
  console.log('PASS: npm wizard, PTY result, stored entrypoint and workspace runner method '+method);
}

export function startModelFixture(exec,detached) {
  exec('mkdir','-p','-m','700','/run/pappai/private/profiles','/run/pappai/private/state');
  exec('node','-e',"require('fs').writeFileSync('/tmp/panel-auth.json',JSON.stringify({OPENAI_API_KEY:'panel-test-only'}),{mode:0o600})");
  detached('node','-e','('+serveModel.toString()+')()');
}

export async function exerciseCodexPanel(page, exec, detached, {featuresOnly=false}={}) {
  startModelFixture(exec,detached);
  const click = id => page.locator('#'+id).click();
  const fill = (id,value) => page.locator('#'+id).fill(value);
  const chooseNode = name => page.locator('#nodes').getByRole('button',{name,exact:true}).click();
  await page.locator('[data-node="~"]').click();
  async function create(type,name) {
    await page.locator('[data-action="create/'+type+'"]').click();
    const dialog=page.locator('#node-tree-dialog');
    await dialog.getByLabel('Name',{exact:true}).fill(name);
    await dialog.getByRole('button',{name:'Create',exact:true}).click();
    await page.waitForFunction(n => document.querySelector('#node-name').textContent === n,name);
    return page.locator('#node-id').textContent();
  }
  const team = await create('team','Panel team');
  exec('pappai','call',team,'$.permissions.set','{"permissions":null}');
  const profile = await create('profile','Panel profile');
  await click('show-profile');
  await fill('auth-file','/tmp/panel-auth.json');
  await page.locator('#profile-import button').click();
  await page.getByText('Codex credentials imported.',{exact:true}).waitFor();
  await chooseNode('Panel team');
  const app = await create('app','Panel agent');
  exec('pappai','call',app,'$.permissions.set','{"permissions":[{"write":"/workspace","network":true}]}');
  await page.locator('[data-action="configuration"]').click();
  await page.locator('#app-profile select').selectOption(profile);
  await page.locator('#app-profile button').click();
  await page.getByLabel('Manifest source').selectOption('template/codex/persistentAgent');
  await page.getByRole('textbox',{name:'Working directory'}).fill('/workspace');
  await click('app-save');
  await page.locator('#app-feedback').getByText('Manifest saved.',{exact:true}).waitFor();
  await chooseNode('Panel profile');
  await click('show-profile');
  await page.locator('#scope-app').selectOption(app);
  await page.getByRole('button',{name:'Save access scope',exact:true}).click();
  await page.getByText('Access scope saved.',{exact:true}).waitFor();
  await click('lifecycle-start');
  await page.locator('#node-status[data-state=working]').waitFor();
  await chooseNode('Panel agent'); await click('app-start');
  await page.locator('#app-status').filter({hasText:'Running'}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/nodes/'+app);
  const sessions=page.getByRole('link',{name:/^Manage sessions/});
  const openExisting=async session=>{
    await sessions.click();
    await page.getByRole('list',{name:'Sessions'}).getByRole('button',{name:session,exact:true}).click();
    await page.getByRole('button',{name:'Open chat',exact:true}).click();
    await page.waitForURL('**/nodes/'+app+'/chat/'+session);
  };
  const openNew=async session=>{
    await sessions.click();
    await page.getByRole('button',{name:'New chat',exact:true}).click();
    const dialog=page.locator('#new-chat-dialog');
    await dialog.getByRole('textbox',{name:'Session name'}).fill(session);
    await dialog.getByRole('button',{name:'Open chat',exact:true}).click();
    await page.waitForURL('**/nodes/'+app+'/chat/'+session);
  };
  await openNew('first');
  await fill('message','panel greeting');
  await page.locator('#send-message [type=submit]').click();
  await page.locator('#chat').getByText('panel reply',{exact:true}).waitFor({timeout:45000});
  const featurePanel = page.getByRole('navigation', {name:'Features'});
  const disclosure = featurePanel.getByRole('button', {name:'Features',exact:true});
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  await featurePanel.getByRole('button', {name:'Refresh features'}).click();
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  await disclosure.click();
  await featurePanel.getByRole('button', {name:'Expand agent',exact:true}).click();
  await featurePanel.getByRole('button', {name:'Expand agent.session',exact:true}).click();
  assert.equal(await featurePanel.locator('[data-action="features/agent"] .feature-version').textContent(),'v1');
  const contextFeature = featurePanel.locator('[data-action="features/agent.session.context.get"]');
  const contextBar = page.locator('.chat-context-bar');
  assert.equal(await contextFeature.count(),0);
  assert.equal(await contextBar.count(),0);
  const rpc = (method,data) => JSON.parse(exec('pappai','call',app,method,JSON.stringify(data)));
  const source = rpc('$.app.manifest.get',{});
  const settings = Object.values(source.manifest)[0].settings;
  for (const trackContext of [true,false]) {
    settings.trackContext = trackContext;
    rpc('$.app.manifest.set',{source});
    rpc('$.app.restart',{});
    const state = trackContext ? 'visible' : 'detached';
    if (trackContext) await featurePanel.getByRole('button',{name:'Expand agent.session.context',exact:true}).click();
    await contextFeature.waitFor({state});
    await contextBar.waitFor({state});
    assert.equal(new URL(page.url()).pathname,'/nodes/'+app+'/chat/first');
  }
  console.log('PASS: effective contracts update Features and chat in the same open tab');
  if (featuresOnly) return profile;
  await openNew('second');
  await fill('message','second greeting');
  await page.locator('#send-message [type=submit]').click();
  await page.locator('#chat').getByText('second reply',{exact:true}).waitFor({timeout:45000});
  assert.equal(await page.locator('#chat').getByText('panel reply',{exact:true}).count(),0);
  await openExisting('first');
  try { await page.locator('#chat').getByText('panel reply',{exact:true}).waitFor(); }
  catch (error) {
    const history=rpc('agent.session.getHistory',{session:'first'});
    throw Error('Restored chat history: '+JSON.stringify(history)+'; panel: '+await page.locator('#chat').innerText(),{cause:error});
  }
  assert.equal(await page.locator('#chat').getByText('second reply',{exact:true}).count(),0);
  await page.goto(new URL('/nodes/'+app,page.url()).href);
  await page.waitForURL('**/nodes/'+app+'/chat/first');
  await page.locator('#chat').getByText('panel reply',{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:760});
  await page.locator('.breadcrumbs').getByRole('button',{name:'Panel agent'}).click();
  await page.reload();
  await page.locator('#workspace[data-pane=node] #node-name').waitFor();
  assert.equal(new URL(page.url()).pathname,'/nodes/'+app+'/chat/first');
  await page.locator('.breadcrumbs').getByRole('button',{name:'first',exact:true}).click();
  await page.locator('#chat').getByText('panel reply',{exact:true}).waitFor();
  await page.setViewportSize({width:1280,height:800});
  await disclosure.click();
  await featurePanel.getByRole('button', {name:'Expand agent',exact:true}).click();
  const sessionDisclosure=featurePanel.getByRole('button',{name:'Expand agent.session',exact:true});
  if (await sessionDisclosure.isVisible()) await sessionDisclosure.click();
  await page.locator('[data-action="features/agent.session.sendMessage"]').click();
  await page.locator('#schema-block summary').click();
  assert.match(await page.locator('#feature-schema').textContent(),/"input"/);
  const rawSend=page.locator('#method-call').getByRole('button',{name:'JSON',exact:true});
  if (await rawSend.isVisible()) await rawSend.click();
  await fill('arguments','{invalid');
  await page.locator('#method-call [type="submit"]').click();
  await page.getByText(/Invalid JSON/).waitFor();
  const lifecycle = featurePanel.getByRole('button', {name:'Expand $.lifecycle',exact:true});
  if (await lifecycle.isVisible()) await lifecycle.click();
  await featurePanel.locator('[data-action="features/%24.lifecycle.statusChanged"]').click();
  await page.locator('#feature-description').filter({hasText:'event'}).waitFor();
  assert.equal(await page.locator('#method-call').isVisible(), false);
  await featurePanel.locator('[data-action="features/agent.session.getHistory"]').click();
  const raw=page.locator('#method-call').getByRole('button',{name:'JSON',exact:true});
  if (await raw.isVisible()) await raw.click();
  await fill('arguments','{"session":"first"}');
  await page.locator('#method-call [type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#method-result').textContent.includes('panel reply'));
  await page.setViewportSize({width:375,height:750});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.setViewportSize({width:1280,height:800});
  await openExisting('first');
  if (process.env.PAPPAI_BROWSER_SCREENSHOT) await page.screenshot({path:process.env.PAPPAI_BROWSER_SCREENSHOT});
  console.log('PASS: browser runner registration, TEAM, PROFILE import and scope, persistent Codex APP, message and history');
  return profile;
}

export async function exerciseProfileTerminal(page, profile, administrator=false) {
  await page.goto(new URL('/nodes/'+profile+'/features/codex.terminal',page.url()).href);
  const start=page.locator('#start-terminal:visible');
  try {
    await start.waitFor({timeout:20000});
    assert.equal(await start.textContent(),'Run');
    if (administrator) await page.getByRole('checkbox',{name:'Run as administrator'}).check();
    await start.click();
  } catch(error) {
    throw Error('PROFILE launch form '+page.url()+' '+(await page.locator('body').innerText()).slice(-3000),{cause:error});
  }
  const screen = page.locator('.terminal-frame:not([hidden]) .xterm-rows');
  const input = page.locator('.terminal-frame:not([hidden]) .xterm-helper-textarea');
  try {
    const restricted=screen.getByText(/Open restricted/i).first();
    await input.focus();
    if (administrator) {
      await restricted.waitFor({timeout:45000});
      await page.keyboard.press('Enter');
      await screen.getByText(/YOLO mode/i).first().waitFor({timeout:45000});
    } else await screen.getByText(/OpenAI Codex/i).first().waitFor({timeout:45000});
    await page.keyboard.type('terminal greeting',{delay:65});
    await screen.getByText(/terminal greeting/).first().waitFor();
    await new Promise(resolve=>setTimeout(resolve,700)); // A rapid paste followed by Enter inserts a newline in the native TUI.
    await page.keyboard.press('Enter');
    await screen.getByText(/TUI_FIXTURE_OK/).first().waitFor({timeout:60000});
  } catch (error) {
    throw new Error('Disposable PROFILE terminal: '+(await screen.allTextContents()).join('').slice(-3000),{cause:error});
  }
  await page.getByRole('button',{name:'Close terminal',exact:true}).click();
}
