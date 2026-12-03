const string = {type:'string'}
const filter = {anyOf:[string,{type:'array',items:string}]}
const timeoutMs = {type:'integer',minimum:1,maximum:86400000}
const size = {type:'integer',minimum:1,maximum:1000}
const streamId = {id:string}
const paths = {type:'array',items:string,maxItems:128}
const definitions = [
  ['me','Return the id, parentId, type and name of the effective caller.',{},[]],
  ['discover','List visible workspace nodes. Use a returned ID with pappai_help to find its methods.',{},[]],
  ['help','Read a visible node’s contract. Set features to true for all names, or select a method and set schema and doc to true before using pappai_call.',{node:string,
    features:{anyOf:[...filter.anyOf,{const:true}]}, description:{type:'boolean'}, schema:{type:'boolean'}, doc:{type:'boolean'}},['node']],
  ['call','Invoke a permitted JSON method with the node ID, method name and data described by pappai_help. Optional read, write and create lists delegate file paths for this call. Errors after a process APP call is allocated include structuredContent.callId. Use pappai_stream_open for terminal or pipe methods.',{node:string,method:string,data:{},version:string,timeoutMs,read:paths,write:paths,create:paths},['node','method']],
  ['stream_open','Start a permitted method in an advertised stream mode. Returns the call id.',{node:string,method:string,input:{},mode:{enum:['pipe','terminal']},cols:size,rows:size},['node','method','mode'],'stream.open'],
  ['stream_read','Wait for an output chunk {channel,data} in base64, or {exitCode} when the call finishes.',streamId,['id'],'stream.read'],
  ['stream_write','Write a base64-encoded chunk to the call input.',{...streamId,data:{type:'string',maxLength:48*1024}},['id','data'],'stream.write'],
  ['stream_close_input','Finish writing stdin to a pipe call. Output can still be read.',streamId,['id'],'stream.closeInput'],
  ['stream_resize','Set the terminal size in character cells.',{...streamId,cols:size,rows:size},['id','cols','rows'],'stream.resize'],
  ['stream_cancel','Cancel the active call and release its resources.',streamId,['id'],'stream.cancel'],
] as const;

export const mcpTools=definitions.map(([name,description,properties,required])=>({
  name:'pappai_'+name,description,inputSchema:{type:'object' as const,properties,required:[...required],additionalProperties:false}
}));
export const mcpMethods=new Map<string,string>(definitions.map(([name,,,,operation])=>['pappai_'+name,operation ?? name]));
