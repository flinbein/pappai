const {mkdirSync,writeFileSync,existsSync,rmSync}=require('node:fs');
const {createServer}=require('node:net');
const {join}=require('node:path');

const sessions=new Map();
process.on('message',msg=>{
  const reply=result=>process.send({type:'runnerReply',payload:{id:msg.id,result}});
  if (msg.type==='close') return process.disconnect();
  if (msg.type!=='runnerCall') return;
  const {session}=msg.data;
  if (msg.method==='@terminal.prepare') {
    const directory=join('/run/pappai/private/terminals',session);
    mkdirSync(directory,{recursive:true,mode:0o700});
    const socket=join(directory,'model.sock');
    const gateway=createServer(client=>client.end());
    sessions.set(session,{directory,gateway});
    gateway.listen(socket,()=>{
      writeFileSync(join(__dirname,'last-session'),session);
      if (!existsSync(join(__dirname,'pause'))) reply({
        binary:join(__dirname,'codex'),bootstrap:join(__dirname,'terminal-bootstrap.mjs'),
        codeModeHost:join(__dirname,'codex-code-mode-host'),socket,
      });
    });
  }
  if (msg.method==='@terminal.close') {
    const active=sessions.get(session);
    if (active) active.gateway.close(()=>rmSync(active.directory,{force:true,recursive:true}));
    sessions.delete(session);
    reply({});
  }
});
process.send({type:'runnerReady',payload:{kind:'codex',
  runConfigurationSchema:{type:'object',properties:{},additionalProperties:false},
  profileTerminalMethods:{terminal:{description:'Test terminal',schema:{input:{type:'object',additionalProperties:false}}}},
}});
