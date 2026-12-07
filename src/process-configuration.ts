import { nodePathPattern, validatePermissions } from './permits.ts';
import { isDeepStrictEqual } from 'node:util';
import type { ProcessConfiguration } from './process-instance.ts';

const object = (properties:Record<string,unknown>, required:string[] = []) =>
  ({type:'object',properties,required,additionalProperties:false});
const pattern = {$ref:'#/$defs/pattern'};
const name = {type:'string',minLength:1};
const boolean = {type:'boolean'};
const duration = {type:'integer',minimum:1,maximum:2147483647};
const node = {anyOf:[boolean,{type:'string',pattern:'^!?'+nodePathPattern.source.slice(1)}]};
const eventName = {type:'string',pattern:'^(?:(?:[\\w$-]+|\\*)\\.)*(?:[\\w$-]+|\\*{1,2})$'};
const eventEntry = {anyOf:[boolean,{type:'string',pattern:'^!?'+eventName.pattern.slice(1)}]};
const event = {anyOf:[boolean,eventName,{type:'array',items:eventEntry},{
  type:'object',propertyNames:eventName,additionalProperties:{anyOf:[boolean,{type:'object'}]},
}]};
const filter = {node:{anyOf:[node,{type:'array',items:node}]},events:event};
const subscriptions = {type:'object',maxProperties:512,additionalProperties:object(filter,['events'])};
const launch = {
  command:pattern,cwd:name,args:{type:'array',maxItems:255,items:pattern},
  env:{type:'object',propertyNames:{pattern:'^[A-Za-z_][A-Za-z0-9_]*$'},additionalProperties:pattern},
  subscriptions,maxLifetimeMs:duration,
};
const input = object({rpc:boolean,stdin:{anyOf:[pattern,{type:'array',items:pattern}]}});
const response = {anyOf:[{enum:['stdio','rpc']},object({stdout:{enum:['text','json']}},['stdout'])]};
const priority = {type:'integer',minimum:Number.MIN_SAFE_INTEGER,maximum:Number.MAX_SAFE_INTEGER};

export function processInstanceConfigurationSchema(features:unknown) {
  return object({settings:object({
    cwd:name,features,
    queue:object({slots:{type:'integer',minimum:1,maximum:100}}),
    persistent:{type:'object',maxProperties:512,additionalProperties:object({
      ...launch,autorun:boolean,http:boolean,methods:{type:'array',items:name,uniqueItems:true},
    },['command'])},
    triggers:{type:'array',maxItems:512,items:{oneOf:[
      object({...filter,run:object(launch,['command']),priority,input},['events','run']),
      object({method:name,run:object(launch,['command']),priority,input,response},['method','run','response']),
    ]}},
  })},['settings']);
}

export function validateProcessRoutes(settings:any) {
  const methods = new Set(Object.entries<any>(settings.features ?? {})
    .filter(([,feature])=>feature.type==='method').map(([name])=>name));
  const seen = new Set<string>();
  const bind = (method:string) => {
    if (!methods.has(method)) throw Error('Process handler references an undeclared method: '+method);
    if (seen.has(method)) throw Error('Duplicate process method handler: '+method);
    seen.add(method);
  };
  const checkFilter = ({node,events}:any) => validatePermissions([{...(node!==undefined && {node}),events}],false);
  let http = false;
  for (const worker of Object.values<any>(settings.persistent ?? {})) {
    if (worker.http && http) throw Error('Only one process can own the APP HTTP socket');
    http ||= worker.http===true;
    for (const method of worker.methods ?? []) bind(method);
    for (const filter of Object.values(worker.subscriptions ?? {})) checkFilter(filter);
  }
  for (const trigger of settings.triggers ?? []) {
    if (trigger.method) {
      bind(trigger.method);
      const feature=settings.features[trigger.method];
      const cli=feature.pipe===true || feature.terminal===true;
      if ((!cli && trigger.response==='stdio') || (cli && typeof trigger.response==='object') ||
          (trigger.response==='stdio' && (trigger.input?.stdin!==undefined || trigger.input?.rpc)))
        throw Error('Process method response is incompatible with its input or stream mode: '+trigger.method);
    } else checkFilter(trigger);
    for (const filter of Object.values(trigger.run.subscriptions ?? {})) checkFilter(filter);
  }
  if (seen.size!==methods.size) throw Error('Missing process method handler: '+[...methods].find(name=>!seen.has(name)));
}

export function processHotConfiguration(current:ProcessConfiguration,desired:ProcessConfiguration) {
  const active=current.settings;
  const proposed=desired.settings;
  const live=Object.values(active.persistent ?? {});
  const next=Object.values(proposed.persistent ?? {});
  if (!live.length && !next.length) return desired;
  const protectedMethods=new Set([...live,...next].flatMap(worker=>worker.methods ?? []));
  const independent=(trigger:{method?:string})=>!trigger.method || !protectedMethods.has(trigger.method);
  const currentFeatures=(active as {features?:Record<string,unknown>}).features ?? {};
  const proposedFeatures=(proposed as {features?:Record<string,unknown>}).features ?? {};
  const features=Object.fromEntries([
    ...Object.entries(proposedFeatures).filter(([name])=>!protectedMethods.has(name)),
    ...Object.entries(currentFeatures).filter(([name])=>protectedMethods.has(name)),
  ]);
  const triggers=[...(proposed.triggers ?? []).filter(independent),
    ...(active.triggers ?? []).filter(trigger=>!independent(trigger))];
  if (!isDeepStrictEqual(current.options,desired.options) || current.directory!==desired.directory || active.cwd!==proposed.cwd)
    return current;
  const settings={...proposed,features,
    ...(active.persistent!==undefined && {persistent:active.persistent}),
    ...(proposed.triggers!==undefined || active.triggers!==undefined ? {triggers} : {})};
  if (active.persistent===undefined) delete settings.persistent;
  return {...desired,settings};
}
