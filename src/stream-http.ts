import {randomUUID} from 'node:crypto';
import {once,EventEmitter} from 'node:events';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {WebSocket} from 'ws';
import {MethodStream,frames,writeBytes} from './method-stream.ts';

type Binding={
  stream:MethodStream; owner:(req:IncomingMessage)=>boolean;
  upload:boolean; uploaded:boolean; download:boolean; downloaded:boolean;
  response?:ServerResponse; uploadRequest?:IncomingMessage; attach:EventEmitter; lost:boolean;
};
export function streamHttp(user:(req:IncomingMessage,touch?:boolean,session?:string)=>string|null,address:URL) {
  const bindings=new Map<string,Binding>();
  async function handle(path:string,req:IncomingMessage,res:ServerResponse) {
    const match=/^\/api\/streams\/([a-f0-9-]+)\/(stdin|stdout)$/.exec(path);
    if (!match) return false;
    const binding=bindings.get(match[1]);
    if (!binding || !binding.owner(req)) {res.writeHead(404).end(); return true;}
    const {stream}=binding;
    try {stream.check();} catch {res.writeHead(403).end(); return true;}
    if (match[2]==='stdin') {
      if (req.method!=='POST' || req.headers.origin!==address.origin) {res.writeHead(403).end(); return true;}
      if (req.headers['content-type']?.split(';')[0]!=='application/octet-stream') {res.writeHead(415).end(); return true;}
      if (!binding.upload || binding.uploaded || !stream.inputReady || stream.inputEnded) {res.writeHead(409).end();return true;}
      binding.uploaded=true;binding.uploadRequest=req;
      try {
        for await (const chunk of req) {
          stream.check();
          if (stream.inputEnded) break;
          await writeBytes(stream.input,chunk);
        }
        stream.endInput(!req.complete); res.writeHead(204).end();
      } catch {stream.endInput(true); res.destroy();}
      finally {binding.uploadRequest=undefined;}
    } else {
      if (req.method!=='GET' || !binding.download || binding.downloaded) {res.writeHead(409).end();return true;}
      binding.downloaded=true;binding.response=res;
      res.setHeader('Content-Type','application/octet-stream');
      res.setHeader('Content-Disposition','attachment; filename="stdout.bin"');
      res.on('error',()=>{});
      res.once('close',()=>{binding.lost=true;binding.attach.emit('change');});
      binding.attach.emit('change');
    }
    return true;
  }
  async function relay(req:IncomingMessage,ws:WebSocket,stream:MethodStream,stdin:string,stdout:string) {
    const id=randomUUID(),url='/api/streams/'+id;
    const actor=user(req,false),session=new URL(req.url!,address).searchParams.get('browserSession') ?? undefined;
    const active=()=>ws.readyState===WebSocket.OPEN;
    const binding:Binding={stream,owner:r=>active() && (session!==undefined || req.headers.cookie===r.headers.cookie) &&
      user(r,false,session)===actor,upload:stdin==='file',uploaded:false,download:stdout==='download',downloaded:false,attach:new EventEmitter(),lost:false};
    bindings.set(id,binding);
    let pending=0,offered=false;
    const send=(value:object)=>{if(active()) ws.send(JSON.stringify(value));};
    const cancel=()=>{binding.uploadRequest?.destroy();binding.response?.destroy();binding.attach.emit('change');if(active())ws.close(1011);};
    stream.once('cancel',cancel);
    const offer=async()=>{
      if (!offered) {offered=true;send({stdoutUrl:url+'/stdout'});}
      while (!binding.response && active() && !stream.life.signal.aborted)
        await once(binding.attach,'change',{signal:stream.life.signal});
      return binding.response;
    };
    stream.once('started',program=>send({started:true,program,sandboxed:stream.sandboxed}));
    stream.once('startFailed',error=>send({startFailed:true,error}));
    stream.once('stdinReady',()=>{if(binding.upload)send({stdinUrl:url+'/stdin'});});
    stream.once('stdinClosed',()=>{
      if (binding.upload) {
        send({stdinClosed:true});
        if (!binding.uploadRequest?.complete) binding.uploadRequest?.destroy();
      }
    });
    ws.on('message',async(raw,binary)=>{
      try {
        stream.check();
        if (!user(req,binary,session)) throw Error('Session expired');
        if (binary) {
          if (stdin!=='keyboard' || stream.inputEnded || stream.input.writableLength>65536) throw Error('Unexpected keyboard input');
          const bytes=Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          if (!stream.input.write(bytes)) {ws.pause();stream.input.once('drain',()=>ws.resume());}
          return;
        }
        const msg=JSON.parse(raw.toString());
        if (msg.rendered!==undefined) {
          if (!Number.isInteger(msg.rendered) || msg.rendered<1 || msg.rendered>pending) throw Error('Invalid acknowledgement');
          pending-=msg.rendered;binding.attach.emit('change');
        } else if (msg.eof===true && stdin==='keyboard') stream.endInput();
        else stream.resize(msg.cols,msg.rows);
      } catch {ws.close(1008,'Invalid stream control');}
    });
    ws.once('close',()=>{stream.cancel();binding.attach.emit('change');});
    try {
      for await (const {kind,data} of frames(stream.output)) {
        if (kind===1 && binding.download) {
          const res=await offer();
          if (res && !binding.lost) {
            try {await writeBytes(res,data);} catch {binding.lost=true;}
          }
        } else {
          while (pending>=131072 && active()) await once(binding.attach,'change',{signal:stream.life.signal});
          if (!active()) break;
          pending+=data.length; ws.send(data);
        }
      }
      const code=stream.result ?? 1;
      if (binding.download && code===0) (await offer())?.end();
      else if (binding.response) binding.response.destroy();
      send({exitCode:code}); if(active()) ws.close(1000);
    } finally {
      bindings.delete(id);stream.removeListener('cancel',cancel);
      if (!binding.response?.writableEnded) binding.response?.destroy();
    }
  }
  return {handle,relay};
}
