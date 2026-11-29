type JsonObject = Record<string, any>;
export function record(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const pointer = {type:'string',pattern:'^(?:/(?:[^~/]|~[01])*)*$'};
export const patternDefinition = {anyOf:[
  {type:'string'},
  {type:'object',additionalProperties:false,required:['select','from'],
    properties:{select:pointer,from:{enum:['parameters','options']}}},
  {type:'object',additionalProperties:false,required:['select','from'],
    properties:{select:pointer,from:{const:'configuration'},resolve:{const:true}}},
  {type:'object',additionalProperties:false,required:['value','replace'],
    properties:{value:{$ref:'#/$defs/pattern'},replace:{type:'object',maxProperties:128,
      propertyNames:{type:'string',minLength:1,pattern:'^[^{}]+$'},additionalProperties:{$ref:'#/$defs/pattern'}}}},
]};
function segments(path: string) {
  if (typeof path!=='string' || !/^(?:\/(?:[^~/]|~[01])*)*$/.test(path)) throw Error('Invalid Pattern JSON Pointer');
  return path ? path.slice(1).split('/').map(key=>key.replaceAll('~1','/').replaceAll('~0','~')) : [];
}
export type PatternSources = {configuration:JsonObject;options:JsonObject;parameters:JsonObject};
function expression(value:any) {
  return record(value) && (Object.hasOwn(value,'from') && Object.hasOwn(value,'select') ||
    Object.hasOwn(value,'replace') && Object.hasOwn(value,'value'));
}
function selected(value:any,parts:string[]) {
  for (const key of parts) {
    if (!value || typeof value!=='object' || !Object.hasOwn(value,key) ||
      Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
    value=value[key];
  }
  return value;
}
const maxBytes=1024*1024;
export function resolvePattern(value:any,sources:PatternSources):string {
  const active=new Set<string>();
  let work=0,steps=0;
  function limited(value:string) {
    work+=Buffer.byteLength(value);
    if (work>maxBytes*8 || Buffer.byteLength(value)>maxBytes) throw Error('Pattern expansion exceeds size limit');
    return value;
  }
  function evaluate(value:any,depth:number):string {
    if (++steps>8192) throw Error('Pattern evaluation exceeds work limit');
    if (depth>48) throw Error('Pattern depth exceeded');
    if (typeof value==='string') return limited(value);
    if (!expression(value)) throw Error('Invalid Pattern');
    if (Object.hasOwn(value,'select')) {
      if (!['configuration','parameters','options'].includes(value.from) ||
        Object.keys(value).some(key=>!['select','from','resolve'].includes(key)) ||
        Object.hasOwn(value,'resolve') && (value.from!=='configuration' || value.resolve!==true)) throw Error('Invalid Pattern selector');
      const parts=segments(value.select);
      const result=selected(sources[value.from as keyof PatternSources],parts);
      if (result===undefined) {
        if (value.from==='options' && parts.length===1) return '';
        throw Error('Pattern selection unavailable');
      }
      if (!value.resolve) return limited(typeof result==='string' ? result : JSON.stringify(result));
      if (active.has(value.select)) throw Error('Pattern configuration reference cycle');
      active.add(value.select);
      try { return evaluate(result,depth+1); } finally { active.delete(value.select); }
    }
    if (!record(value.replace) || Object.keys(value).length!==2) throw Error('Invalid Pattern replacement');
    const template=evaluate(value.value,depth+1);
    const replacements=new Map(Object.entries(value.replace).map(([key,v])=>[key,evaluate(v,depth+1)]));
    let bytes=0;
    return limited(template.replace(/\{\{([^{}]+)\}\}/g,(token,key)=>{
      const part=replacements.get(key) ?? token;
      bytes+=Buffer.byteLength(part);
      if (bytes>maxBytes) throw Error('Pattern expansion exceeds size limit');
      return part;
    }));
  }
  return evaluate(value,0);
}
export function patternResolver(sources:PatternSources) {
  let bytes=0;
  return (pattern:any)=>{
    const result=resolvePattern(pattern,sources);
    bytes+=Buffer.byteLength(result);
    if (bytes>maxBytes) throw Error('Resolved settings exceed size limit');
    return result;
  };
}
export function mapPatterns(value:any,apply:(pattern:any)=>any,depth=0):any {
  if (depth>64) throw Error('Configuration depth exceeded');
  if (expression(value)) return apply(value);
  if (Array.isArray(value)) return value.map(v=>mapPatterns(v,apply,depth+1));
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,mapPatterns(v,apply,depth+1)]));
}
export function validateOptionReferences(settings:any,options:JsonObject) {
  function inspect(pattern:any,depth:number) {
    if (depth>48) throw Error('Pattern depth exceeded');
    if (!expression(pattern)) return;
    if (pattern.from==='options') {
      const [key]=segments(pattern.select);
      if (!key || !Object.hasOwn(options,key)) throw Error('Pattern references an undeclared option');
    }
    if (record(pattern.replace)) {
      inspect(pattern.value,depth+1);
      for (const v of Object.values(pattern.replace)) inspect(v,depth+1);
    }
  }
  // Schema literals are data, even when a const or an example resembles a Pattern.
  function inspectCommand(command:any) {
    if (!record(command)) return;
    inspect(command.command,0);
    if (Array.isArray(command.args)) for (const arg of command.args) inspect(arg,0);
    if (record(command.env)) for (const v of Object.values(command.env)) inspect(v,0);
  }
  const {features,methods,rpc,...runtime}=settings;
  inspectCommand(rpc);
  mapPatterns(runtime,p=>inspect(p,0));
  for (const feature of Object.values<any>(features ?? {}))
    if (feature?.command) inspectCommand(feature.command);
  for (const method of Object.values<any>(methods ?? {})) {
    if (!record(method)) continue;
    const {inputSchema,outputSchema,...handler}=method;
    mapPatterns(handler,p=>inspect(p,0));
  }
}
