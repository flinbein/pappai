import {NodeStopUnconfirmed} from './node-rpc-errors.ts';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {compilePolicySchema} from './policy-schema.ts';
import {mcpMethods,mcpTools} from './http-mcp-tools.ts';
import type {Store} from './store.ts';

const validators=new Map(mcpTools.map(tool=>[tool.name,compilePolicySchema(tool.inputSchema)]));

export function workspaceMcp(store:Store,actor:string,check:()=>void,
  invoke:(method:string,params:any,signal:AbortSignal,onCallAllocated?:(callId:string)=>void)=>Promise<unknown>) {
  const server=new Server({name:'pappai',version:'1'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,()=>{
    check();
    return {tools:mcpTools};
  });
  server.setRequestHandler(CallToolRequestSchema,async(request,{signal})=>{
    let callId:string|undefined;
    try {
      check();
      const {name,arguments:params={}}=request.params;
      const method=mcpMethods.get(name);
      if (!method) throw Error('Unknown tool');
      if (!validators.get(name)?.(params)) throw Error('Invalid tool arguments');
      let result;
      if (method==='me') {
        const {id,parentId,type,name}=store.get(actor)!;
        result={id,parentId,type,name};
      } else result=await invoke(method,params,signal,method==='call' ? id=>{callId=id;} : undefined);
      check();
      const content=[{type:'text' as const,text:JSON.stringify(result ?? null)}];
      if (callId && result && typeof result==='object' && !Array.isArray(result) && 'ok' in result && result.ok===false)
        return {isError:true,content,structuredContent:{...result,callId}};
      return {content};
    } catch(error) {
      const text=error instanceof NodeStopUnconfirmed
        ? JSON.stringify({code:'STOP_UNCONFIRMED',appIds:error.appIds,message:error.message})
        : (error as Error).message;
      return {isError:true,content:[{type:'text',text}],...(callId && {structuredContent:{callId,message:(error as Error).message}})};
    }
  });
  return server;
}
