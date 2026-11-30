import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import type {Readable} from 'node:stream';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import type {AddressInfo} from 'node:net';
import type {Assignment} from './runner.ts';
import {spawnAppCommand} from './sandbox.ts';

// Loaded by the trusted runner. Only the validated executable enters the APP
// namespace. The connection capability stays with the runner and app-server.
export async function openExecEnvironment(job:Assignment, executable:string, cwd:string) {
  if (!job.sandbox || !job.runtimeMounts?.some(m=>m.target==='/run/pappai/terminal.sock'))
    throw Error('Executor RPC socket unavailable');
  const authBearerToken=randomBytes(32).toString('hex');
  const server=createServer({headersTimeout:5000,requestTimeout:5000},(_req,res)=>res.writeHead(404).end());
  const maxFrame=32*1024*1024;
  const ws=new WebSocketServer({noServer:true,maxPayload:maxFrame});
  const children=new Set<ReturnType<typeof spawnAppCommand>>();
  let signalDisconnect!:()=>void;
  const disconnected=new Promise<void>(resolve=>{signalDisconnect=resolve;});
  let closed=false;
  let consumed=false;
  server.on('upgrade',(req,socket,head)=>{
    if (closed || consumed || req.headers.authorization!=='Bearer '+authBearerToken) {
      socket.destroy();return;
    }
    ws.handleUpgrade(req,socket,head,client=>{
      consumed=true;
      let child:ReturnType<typeof spawnAppCommand>;
      try {
        child=spawnAppCommand({...job,runtimeMounts:[...job.runtimeMounts!,
          {source:executable,target:'/run/pappai/exec-server',readonly:true}],
          settings:{command:'/run/pappai/exec-server',args:['exec-server','--listen','stdio'],
            cwd,env:{HOME:'/tmp'}}});
      } catch {signalDisconnect();client.terminate();return;}
      children.add(child);
      (child.stdio[4] as Readable).resume();
      child.stderr?.resume();
      const stop=()=>{child.kill('SIGKILL');client.terminate();};
      client.on('error',stop);
      client.once('close',()=>child.kill('SIGKILL'));
      child.on('error',stop);
      child.once('close',()=>{children.delete(child);client.terminate();signalDisconnect();});
      child.stdin!.on('error',stop);
      client.on('message',data=>{
        try {
          const frame=JSON.stringify(JSON.parse(data.toString()))+'\n';
          if (!child.stdin!.write(frame)) {client.pause();child.stdin!.once('drain',()=>client.resume());}
        } catch {stop();}
      });
      let fragments:Buffer[]=[];
      let length=0;
      child.stdout!.on('data',(chunk:Buffer)=>{
        let start=0;
        while(start<chunk.length) {
          const end=chunk.indexOf(10,start);
          const part=chunk.subarray(start,end===-1 ? chunk.length : end);
          length+=part.length;
          if (length>maxFrame || client.bufferedAmount>maxFrame) {stop();return;}
          fragments.push(part);
          if (end===-1) break;
          client.send(Buffer.concat(fragments,length),{binary:false},err=>{if(err)stop();});
          fragments=[];length=0;start=end+1;
        }
      });
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {disconnected,registration:{environmentId:'app',authBearerToken,
    execServerUrl:'ws://127.0.0.1:'+(server.address() as AddressInfo).port},
    async close(){
      closed=true;
      const exited=[...children].map(child=>once(child,'close').catch(()=>{}));
      for(const client of ws.clients)client.terminate();
      for(const child of children)child.kill('SIGKILL');
      ws.close();
      const shutdown=new Promise<void>(resolve=>server.close(()=>resolve()));
      server.closeAllConnections();
      await Promise.all([...exited,shutdown]);
    }};
}
