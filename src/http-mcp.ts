import express from 'express';
import type {IncomingMessage} from 'node:http';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {mcpOAuth} from './mcp-oauth.ts';
import {workspaceMcp} from './mcp-server.ts';
import type {Store,PermissionContext} from './store.ts';
import type {Controller} from './controller.ts';

export function createHttpMcp(site:URL,store:Store,controller:Controller,
  identity:(req:IncomingMessage)=>{user:string;browserSession:string}|null,
  invoke:(actor:string,method:string,params:any,signal:AbortSignal,context:PermissionContext,onCallAllocated?:(callId:string)=>void)=>Promise<any>,
  streams:(owner:string,actor:string,method:string,params:any,valid:()=>boolean,context:PermissionContext,signal:AbortSignal)=>Promise<any>) {
  const {app,active,token}=mcpOAuth(site,store,identity,async(user,name,permissions)=>{
    const signal=AbortSignal.timeout(10000);
    const call=(node:string,method:string,data:unknown)=>controller.browserCall(user,{node,method,data},signal);
    const {id}=await call(user,'$.user.createClient',{name});
    if (permissions!==null) await call(id,'$.permissions.set',{permissions});
    await call(id,'$.lifecycle.start',{});
    return id;
  },async node=>{await controller.call('~',{node,method:'$.lifecycle.stop',data:{}});});
  app.all('/api/mcp',express.json({limit:'1mb'}),async(req,res)=>{
    if(req.headers.origin && req.headers.origin!==site.origin){res.sendStatus(403);return;}
    const bearer=/^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '');
    const row=bearer && token(bearer[1],'access');
    const actor=row && active(row.node);
    if(!row || !actor){
      res.setHeader('WWW-Authenticate','Bearer resource_metadata="'+site.origin+'/.well-known/oauth-protected-resource/api/mcp"');
      res.sendStatus(401);return;
    }
    if(req.method!=='POST'){res.setHeader('Allow','POST');res.sendStatus(405);return;}
    const client=row.node, context=[{subjects:[],clientId:client}];
    const current=()=>active(client)===actor;
    const server=workspaceMcp(store,actor,()=>{
      if (!current()) throw Error('Inactive MCP client');
      store.validateContext(actor,context);
    },async(method,params,signal,onCallAllocated)=>{
      if (method.startsWith('stream.')) return streams('client:'+client,actor,method,params,current,context,signal);
      return invoke(actor,method,params,signal,context,onCallAllocated);
    });
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    res.once('close',()=>{void server.close();});
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  });
  return app;
}
export function mcpPath(path:string) {
  return ['/api/mcp','/api/mcp/consent','/authorize','/token','/register',
    '/.well-known/oauth-authorization-server','/.well-known/oauth-protected-resource/api/mcp'].includes(path);
}
