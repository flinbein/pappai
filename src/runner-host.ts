import { ProcessInstance, type ProcessServices } from './process-instance.ts';
import { processRunConfigurationSchema } from './manifest.ts';

const appInstances = new Map<string, ProcessInstance>();
const instanceWorkers = new Map<string,string>();
type Lease=Awaited<ReturnType<ProcessServices['reserve']>>;
const leases = new Map<string,{resolve:(value:Lease)=>void;reject:(error:Error)=>void}>();
let closing = false;
function emit(type: string, payload: object) {
  if (process.connected) process.send?.({type, payload}, () => {});
}

function closeIfIdle() {
  if (closing && !appInstances.size && process.connected) process.disconnect();
}

function close() {
  closing = true;
  for (const lease of leases.values()) lease.reject(Error('Process runner is closing'));
  leases.clear();
  for (const [id,instance] of appInstances) void instance.close().finally(()=>{
    appInstances.delete(id);
    closeIfIdle();
  });
  closeIfIdle();
}

async function instanceRequest(msg:any) {
  const {id,method,data}=msg;
  try {
    let result:unknown={};
    if (method==='@instance.configure') {
      if (closing || appInstances.has(data.appId)) throw Error('Process APP instance is unavailable');
      const {appId,instanceId}=data;
      const request=(type:string,payload:object,id:string)=>new Promise<Lease>((resolve,reject)=>{
          if (closing || !process.connected) return reject(Error('Process runner is closing'));
          leases.set(id,{resolve,reject});
          emit(type,{...payload,appId,instanceId,id});
      });
      const services:ProcessServices={
        reserve:(id,cwd,http,callId,selectors)=>request('instanceExecutor',{cwd,http,callId,selectors},id),
        assign:async(workerId,callId)=>{await request('instanceCallAssign',{workerId,callId},`${workerId}:${callId}`);},
        request:(workerId,msg)=>emit('request',{appId,workerId,...msg}),
        stderr:(id,bytes)=>emit('stderr',{appId,id,data:bytes.toString('base64')}),
        diagnostic:data=>emit('instanceStderr',{appId,instanceId,data}),
        release:id=>{ instanceWorkers.delete(id); emit('exit',{appId,id}); },
      };
      appInstances.set(appId,new ProcessInstance(appId,data.configuration,data.sandbox,undefined,{
        ...services,
        reserve:async(...args)=>{
          const result=await services.reserve(...args);
          instanceWorkers.set(args[0],appId);
          return result;
        },
      }));
    } else {
      const instance=appInstances.get(data.appId);
      if (!instance && method!=='@instance.stop') throw Error('Unknown process APP instance');
      if (method==='@instance.stop') {
        await instance?.close();
        appInstances.delete(data.appId);
      } else if (method==='@instance.state') result=instance!.state();
      else if (method==='@instance.resume') result=await instance!.resume();
      else if (method==='@instance.restart') result=await instance!.restart(data.configuration);
      else if (method==='@instance.update') result=instance!.update(data.configuration);
      else if (method==='@instance.completeCall') instance!.completeCall(data.workerId,data.callId,data.value,data.error);
      else if (method==='@instance.openPipe') result=instance!.openPipe(data.input,data.deadline,data.geometry);
      else if (method==='@instance.readPipe') result=await instance!.readPipe(data.id);
      else if (method==='@instance.writePipe') result=await instance!.writePipe(data.id,data.chunk);
      else if (method==='@instance.resizePipe') result=await instance!.resizePipe(data.id,data.geometry);
      else if (method==='@instance.closePipe') instance!.closePipe(data.id);
      else if (method==='@instance.call') result=await instance!.call(data.input,data.deadline);
      else if (method==='@instance.event') instance!.event(data.input);
      else if (method==='@instance.cancel') instance!.cancel(data.id);
      else throw Error('Unknown process APP instance operation');
    }
    emit('runnerReply',{id,result:method==='@instance.configure' ? {resume:true} : result});
  } catch (error) {
    emit('runnerReply',{id,error:(error as Error).message});
  }
}

process.on('message', (msg: any) => {
  if (msg.type==='runnerCall' && msg.method?.startsWith('@instance.')) void instanceRequest(msg);
  else if (msg.type==='instanceExecutorReply') {
    const lease=leases.get(msg.id);
    leases.delete(msg.id);
    if (msg.error!==undefined) lease?.reject(Error(msg.error));
    else lease?.resolve(msg.result);
  } else if (msg.type==='response' && instanceWorkers.has(msg.id)) {
    appInstances.get(instanceWorkers.get(msg.id)!)?.respond(msg.id,msg.requestId,msg.response);
  }
  else if (msg.type === 'close') close();
});
process.on('disconnect', close);
emit('runnerReady',{appInstances:true,appExecutorSnapshot:true,runConfigurationSchema:processRunConfigurationSchema});
