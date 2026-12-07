import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { configurationDictionary, validateNamedManifest } from './manifest-options.ts';
import { processRunConfigurationSchema } from './manifest.ts';
import { compilePolicySchema } from './policy-schema.ts';
import { validateProcessRoutes } from './process-configuration.ts';

export const processTemplates = [
  {template:'eventHandler',name:'Event handler',type:'form',description:'Run a command when an event matches.'},
  {template:'commandMethods',name:'Command methods',type:'form',description:'Run a separate command for each stream or terminal method.'},
  {template:'persistentProcess',name:'Persistent process',type:'form',description:'Run a persistent service with optional automatic startup.'},
];
type Json = Record<string,any>;
type Context = {manifest?:any; fileSource?:boolean; configuration?:string; readDenied?:boolean};
const object = (properties:Json,required=Object.keys(properties)) => ({type:'object',properties,required,additionalProperties:false});
const string = {type:'string',pattern:'^[^\\u0000]*$'};
const boolean = {type:'boolean'};
const optionName = {type:'string',pattern:'^[A-Za-z0-9_.-]{1,128}$'};
const env = {type:'object',propertyNames:{pattern:'^[A-Za-z_][A-Za-z0-9_]*$'},
  additionalProperties:{anyOf:[string,object({secret:optionName})]}};
const commandFields = {command:object({command:{...string,minLength:1},args:{type:'array',maxItems:255,items:string}}),
  cwd:{...string,minLength:1},env};
const method = {...object({name:{type:'string',pattern:'^[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*$'},
  description:{type:'string',maxLength:255},terminal:boolean,pipe:boolean,...commandFields},['name','command','cwd']),
  anyOf:[{properties:{terminal:{const:true}},required:['terminal']},{properties:{pipe:{const:true}},required:['pipe']}]};
const schemas:Json = {
  commandMethods:object({methods:{type:'array',minItems:1,maxItems:512,items:method}}),
  persistentProcess:object({...commandFields,autorun:boolean},['command','cwd']),
  eventHandler:object({...commandFields,node:string,events:{...string,minLength:1},
    input:{enum:['stdin','rpc','none']},concurrency:{type:'integer',minimum:1,maximum:100}},
  ['command','cwd','events','input','concurrency']),
};
const caller = {from:'parameters',select:'/caller'};
const field = (type:string,key:string,label:string,required=true) => ({type,key,label,required});
const warning = (text:string) => ({type:'paragraph',level:'warning',text});
const commandElements = [field('command','command','Command'),field('directory','cwd','Working directory'),field('env','env','Environment',false)];
const matches = compilePolicySchema(processRunConfigurationSchema);

function target(template:string,context:Context) {
  if (!Object.hasOwn(schemas,template)) throw Error('Unknown process form template');
  const raw=context.readDenied ? undefined : context.manifest;
  const base:Json=configurationDictionary(raw) ? structuredClone(raw) : {};
  const key=context.configuration && Object.hasOwn(base,context.configuration) ? context.configuration : template;
  const variant=Object.hasOwn(base,key) ? base[key] : undefined;
  const old=variant && matches({settings:variant.settings}) ? variant : undefined;
  return {base,key,old};
}

function readCommand(command:any,settings:Json,options:Json,method:boolean,loss:Set<string>) {
  function literal(value:any) {
    if (typeof value==='string') return value;
    loss.add('Applying replaces Patterns that cannot be represented by these command fields.');
    return '';
  }
  const env=Object.fromEntries(Object.entries<any>(command?.env ?? {}).flatMap(([key,value]):[string,any][]=>{
    if (method && key==='PAPPAI_CALLER') {
      if (!isDeepStrictEqual(value,caller)) loss.add('Applying replaces the PAPPAI_CALLER setting with the method caller.');
      return [];
    }
    if (typeof value==='string') return [[key,value]];
    const option=value?.from==='options' && /^\/[A-Za-z0-9_.-]+$/.test(value.select) && value.select.slice(1);
    if (option && Object.hasOwn(options,option) && options[option].secret) return [[key,{secret:option}]];
    return [[key,literal(value)]];
  }));
  const cwd=command?.cwd ?? settings.cwd ?? '/';
  return {command:{command:literal(command?.command ?? ''),args:(command?.args ?? []).map(literal)},env,
    cwd};
}

export function processTemplateForm(template:string,manifest:any,context:Context={}) {
  const {old}=target(template,{...context,manifest});
  const loss=new Set<string>(), elements:any[]=[];
  if (context.readDenied) loss.add('The current manifest is unavailable. Applying replaces it using only this form.');
  else if (manifest && !configurationDictionary(manifest)) loss.add('Applying replaces the existing legacy manifest.');
  if (context.fileSource) loss.add('Applying a new manifest stops this APP from following the file.');
  const settings=old?.settings ?? {};
  const command=(c:any,method=false)=>readCommand(c,settings,old?.options ?? {},method,loss);
  let formData:Json;
  if (template==='commandMethods') {
    const newItem={name:'',description:'',terminal:false,pipe:true,...command(undefined,true)};
    const methods=(settings.triggers ?? []).filter((trigger:any)=>trigger.response==='stdio').map((trigger:any)=>{
      const {method:name}=trigger;
      const f=settings.features?.[name] ?? {};
      if (!isDeepStrictEqual(f.schema,{input:{type:'object',maxProperties:0}}))
        loss.add('Applying replaces the input and output schemas of edited methods with an empty-object input.');
      return {name,description:f.description,terminal:!!f.terminal,pipe:!!f.pipe,...command(trigger.run,true)};
    });
    formData={methods:methods.length ? methods : [{...newItem,name:'run'}]};
    elements.push({type:'array',key:'methods',label:'Methods',required:true,newItem,addLabel:'Add method',item:{type:'object',elements:[
      field('text','name','Method name'),field('text','description','Description',false),field('checkbox','terminal','Terminal (PTY)',false),
      field('checkbox','pipe','Stream (pipes)',false),...commandElements]}});
  } else {
    if (template==='eventHandler') {
      const trigger=(settings.triggers ?? []).find((entry:any)=>Object.hasOwn(entry,'events'));
      formData={...command(trigger?.run),node:typeof trigger?.node==='string' ? trigger.node : '',
        events:typeof trigger?.events==='string' ? trigger.events : '',concurrency:settings.queue?.slots ?? 1,
        input:trigger?.input?.rpc ? 'rpc' : trigger?.input?.stdin!==undefined || !trigger ? 'stdin' : 'none'};
      elements.push(field('text','node','Source node selector',false),field('text','events','Event name or pattern'),
        ...commandElements,{...field('select','input','Event input'),choices:[
          {value:'stdin',label:'JSON on stdin'},{value:'rpc',label:'pappai RPC'},{value:'none',label:'No input'},
        ]},{...field('number','concurrency','Temporary process slots'),minimum:1,maximum:100});
      if (trigger && typeof trigger.events!=='string') loss.add('Use Custom JSON to edit event filters with a schema or several selectors.');
    } else {
      const worker=Object.values<any>(settings.persistent ?? {})[0];
      formData={...command(worker),autorun:worker?.autorun===true};
      elements.push(...commandElements,field('checkbox','autorun','Autorun',false));
    }
  }
  return {elements:[...Array.from(loss,warning),...elements],formData,schema:schemas[template]};
}

export function generateProcessTemplate(template:string,data:any,context:Context={}) {
  const {base,key,old}=target(template,context);
  const validate=compilePolicySchema(schemas[template]);
  const valid:boolean=validate(data);
  if (!valid) {
    const issue=validate.errors![0];
    throw Error((issue.instancePath || '/')+' '+issue.message);
  }
  const options=Object.assign(Object.create(null),old?.options);
  function command(row:any,path:string,method=false) {
    if (!posix.isAbsolute(row.cwd)) throw Error(path+'/cwd must be an absolute path');
    if (method && Object.hasOwn(row.env ?? {},'PAPPAI_CALLER')) throw Error(path+'/env/PAPPAI_CALLER is reserved by the template');
    const env=Object.fromEntries(Object.entries<any>(row.env ?? {}).map(([name,value])=>{
      if (typeof value==='string') return [name,value];
      const option=value.secret;
      if (options[option] && !options[option].secret) throw Error(path+'/env/'+name+' refers to a public option');
      options[option] ??= {type:'text',secret:true,required:true};
      return [name,{from:'options',select:'/'+option}];
    }));
    if (method) env.PAPPAI_CALLER=caller;
    return {...row.command,cwd:row.cwd,env};
  }
  const settings:Json={features:{},...old?.settings};
  if (template==='commandMethods') {
    const previous=settings.features;
    const oldCommands=(settings.triggers ?? []).filter((trigger:any)=>trigger.response==='stdio');
    const replaced=new Set(oldCommands.map((trigger:any)=>trigger.method));
    const features=Object.assign(Object.create(null),Object.fromEntries(Object.entries(previous).filter(([name])=>!replaced.has(name))));
    const triggers=(settings.triggers ?? []).filter((trigger:any)=>trigger.response!=='stdio');
    for (const [i,row] of data.methods.entries()) {
      const path='/methods/'+i;
      if (Object.hasOwn(features,row.name)) throw Error(path+'/name duplicates another feature name');
      features[row.name]={...(Object.hasOwn(previous,row.name) && previous[row.name]),type:'method',
        version:Object.hasOwn(previous,row.name) ? previous[row.name].version : '1',description:row.description ?? '',
        schema:{input:{type:'object',maxProperties:0}},terminal:!!row.terminal,pipe:!!row.pipe};
      triggers.push({method:row.name,run:command(row,path,true),response:'stdio'});
    }
    settings.features=features;
    settings.triggers=triggers;
  } else {
    if (template==='eventHandler') {
      const triggers=[...settings.triggers ?? []];
      const index=triggers.findIndex(entry=>Object.hasOwn(entry,'events'));
      const {node,events,input}=data;
      const entry={...(node && {node}),events,run:command(data,''),
        ...(input==='rpc' && {input:{rpc:true}}),
        ...(input==='stdin' && {input:{stdin:{from:'parameters',select:''}}})};
      if (index<0) triggers.push(entry); else triggers[index]=entry;
      settings.triggers=triggers;
      settings.queue={slots:data.concurrency};
    } else {
      const persistent={...settings.persistent};
      const name=Object.keys(persistent)[0] ?? 'main';
      persistent[name]={...persistent[name],...command(data,''),autorun:data.autorun===true};
      settings.persistent=persistent;
    }
  }
  const variant={settings};
  if (!matches(variant)) throw Error('Generated process configuration exceeds runner limits');
  validateProcessRoutes(settings);
  Object.defineProperty(base,key,{value:{...variant,...(Object.keys(options).length && {options})},enumerable:true,writable:true,configurable:true});
  validateNamedManifest(base);
  return base;
}
