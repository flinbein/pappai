import { EventEmitter } from 'node:events';
import { PassThrough, type Writable, type Readable } from 'node:stream';

export type StreamMode = 'terminal'|'pipe';
export function encodeTerminalSize(cols:number,rows:number,pixelWidth=0,pixelHeight=0) {
  if (![cols,rows].every(n=>Number.isInteger(n)&&n>=1&&n<=1000) ||
      ![pixelWidth,pixelHeight].every(n=>Number.isInteger(n)&&n>=0&&n<=65535) ||
      Boolean(pixelWidth)!==Boolean(pixelHeight)) throw Error('Invalid dimensions');
  const size=Buffer.alloc(pixelWidth ? 8 : 4);
  size.writeUInt16BE(rows,0);
  size.writeUInt16BE(cols,2);
  if (pixelWidth) {
    size.writeUInt16BE(pixelWidth,4);
    size.writeUInt16BE(pixelHeight,6);
  }
  return size;
}

export function packet(kind:number,data:Buffer) {
  const header=Buffer.alloc(5);
  header[0]=kind;
  header.writeUInt32BE(data.length,1);
  return Buffer.concat([header,data]);
}
export async function* frames(source:Readable) {
  let pending:Buffer=Buffer.alloc(0);
  for await (const chunk of source) {
    pending=Buffer.concat([pending,chunk]);
    while (pending.length>=5) {
      const kind=pending[0],size=pending.readUInt32BE(1);
      if (size>1024*1024 || kind>3) throw Error('Invalid stream frame');
      if (pending.length<5+size) break;
      yield {kind,data:pending.subarray(5,5+size)};
      pending=pending.subarray(5+size);
    }
  }
  if (pending.length) throw Error('Incomplete stream frame');
}
export async function writeBytes(target:Writable,bytes:Buffer) {
  if (target.destroyed || target.writableEnded) throw Error('Channel closed');
  await new Promise<void>((resolve,reject)=>{
    const close=()=>reject(Error('Channel closed'));
    target.once('close',close);
    target.write(bytes,error=>{target.off('close',close);if(error) reject(error);else resolve();});
  });
}
export class MethodStream extends EventEmitter {
  readonly input=new PassThrough();
  readonly output=new PassThrough();
  readonly life=new AbortController();
  readonly mode:StreamMode;
  cols:number; rows:number;
  accepted=false; inputReady=false; inputEnded=false; inputAborted=false;
  sandboxed=true;
  result?:number;
  private validate:()=>void;
  private size:Buffer;
  constructor(mode:StreamMode,cols:number,rows:number,validate:()=>void) {
    super();
    this.mode=mode; this.cols=cols; this.rows=rows; this.validate=validate;
    this.size=encodeTerminalSize(cols,rows);
    for (const stream of [this.input,this.output]) stream.on('error',()=>{});
  }
  check() { this.life.signal.throwIfAborted(); this.validate(); }
  term() { return {cols:this.cols,rows:this.rows,stdin:this.mode==='terminal',stdout:this.mode==='terminal',stderr:this.mode==='terminal'}; }
  resize(cols:number,rows:number,pixelWidth?:number,pixelHeight?:number) {
    this.check();
    this.size=encodeTerminalSize(cols,rows,pixelWidth,pixelHeight);
    this.cols=cols; this.rows=rows; this.emit('resize',this.term());
  }
  accept(program:string) {
    this.check();
    if (this.result!==undefined) throw Error('Stream already finished');
    if (!this.accepted) { this.accepted=true; this.emit('started',program); }
  }
  ready() { if (!this.inputReady) { this.inputReady=true; this.emit('stdinReady'); } }
  endInput(aborted=false,notify=false) {
    if (this.inputEnded) return;
    this.inputEnded=true; this.inputAborted=aborted; this.input.end(); if (notify) this.emit('stdinClosed');
  }
  finish(code:number) {
    if (this.result!==undefined) return;
    this.result=code; this.endInput(false,true); this.output.end(); this.emit('finished',code);
  }
  cancel() {
    if (this.life.signal.aborted) return;
    this.life.abort(); this.endInput(true);
    this.input.destroy(); this.output.destroy(); this.emit('cancel');
  }
  async bridge(source:Readable,sink:Writable,publicProgram?:string) {
    const resize=()=>{
      if (this.mode!=='terminal' || sink.destroyed) return;
      sink.write(packet(2,this.size));
    };
    this.on('resize',resize);
    const pump=async()=>{
      for await (const chunk of this.input) {
        for (let offset=0;offset<chunk.length;offset+=32768)
          await writeBytes(sink,packet(1,chunk.subarray(offset,offset+32768)));
      }
      if (this.result===undefined && !sink.destroyed)
        await writeBytes(sink,this.mode==='pipe' ? packet(3,Buffer.alloc(0)) : packet(1,Buffer.from([4])));
    };
    try {
      for await (const frame of frames(source)) {
        if (frame.kind===0) {
          const msg=JSON.parse(frame.data.toString());
          if (msg.error) throw Error(msg.error);
          if (msg.stdinClosed) { this.endInput(false,true); continue; }
          if (msg.started) { this.accept(publicProgram ?? msg.program); this.ready(); resize(); void pump().catch(()=>this.endInput(true)); }
          else if (Number.isInteger(msg.exitCode)) { this.finish(msg.exitCode); return; }
          else throw Error('Invalid stream status');
        } else {
          if (!this.accepted || frame.kind>2) throw Error('Invalid process output');
          await writeBytes(this.output,packet(frame.kind,frame.data));
        }
      }
      throw Error('Stream executor disconnected');
    } finally { this.off('resize',resize); }
  }
}
