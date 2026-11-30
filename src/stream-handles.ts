import {randomUUID} from 'node:crypto';
import {frames,packet,writeBytes,type MethodStream} from './method-stream.ts';

type Reader=ReturnType<typeof frames>;
type Handle={
  owner:string;
  stream:MethodStream;
  reader:Reader;
  reading:boolean;
  nextFrame?:ReturnType<Reader['next']>;
  timer:NodeJS.Timeout;
};

export function streamHandles() {
  const handles=new Map<string,Handle>();
  function closeHandle(id:string) {
    const entry=handles.get(id);
    if (!entry) return;
    entry.stream.cancel();
  }
  async function request(owner:string,method:string,params:any,open:()=>MethodStream,idleMs:number,
    watch:((check:()=>void)=>()=>void)|undefined,requestSignal?:AbortSignal) {
    if (method==='stream.open') {
      if ([...handles.values()].filter(item=>item.owner===owner).length>=16) throw Error('Too many streams');
      const id=randomUUID();
      const stream=open();
      const timer=setTimeout(()=>closeHandle(id),idleMs);
      timer.unref();
      const unwatch=watch?.(()=>{
        if (stream.result===undefined) return;
        try {stream.check();} catch {closeHandle(id);}
      });
      handles.set(id,{owner,stream,reader:frames(stream.output),reading:false,timer});
      stream.once('startFailed',error=>{stream.output.write(packet(2,Buffer.from(error)));});
      stream.once('cancel',()=>{handles.delete(id);unwatch?.();clearTimeout(timer);});
      return {id};
    }
    const entry=handles.get(params?.id);
    if (!entry || entry.owner!==owner) throw Error('Unknown stream');
    entry.timer.refresh();
    const {stream}=entry;stream.check();
    switch(method) {
      case 'stream.cancel':closeHandle(params.id);return {};
      case 'stream.resize':stream.resize(params.cols,params.rows);return {};
      case 'stream.closeInput':stream.endInput();return {};
      case 'stream.write': {
        if (stream.inputEnded || typeof params.data!=='string' || params.data.length>65536 ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(params.data))
          throw Error('Expected base64 stream input');
        await writeBytes(stream.input,Buffer.from(params.data,'base64'));return {};
      }
      case 'stream.read': {
        if (entry.reading) throw Error('Read already pending');
        entry.reading=true;
        let detach: (()=>void)|undefined;
        try {
          requestSignal?.throwIfAborted();
          entry.nextFrame ??= entry.reader.next();
          const frame=await (requestSignal ? Promise.race([entry.nextFrame,new Promise<never>((_,reject)=>{
            const abort=()=>reject(Error('Read cancelled'));
            requestSignal.addEventListener('abort',abort,{once:true});
            detach=()=>requestSignal.removeEventListener('abort',abort);
          })]) : entry.nextFrame);
          requestSignal?.throwIfAborted();
          entry.nextFrame=undefined;
          if (frame.done) {const exitCode=stream.result ?? 1;closeHandle(params.id);return {exitCode};}
          return {channel:frame.value.kind===2 ? 'stderr' : 'stdout',data:frame.value.data.toString('base64')};
        } finally {detach?.();entry.reading=false;}
      }
      default:throw Error('Unknown stream operation');
    }
  }
  function close(owner?:string) {
    for (const [id,entry] of handles) if (owner===undefined || entry.owner===owner) closeHandle(id);
  }
  return {request,close};
}
