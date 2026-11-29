import { dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { namedManifest, validateNamedManifest } from './manifest-options.ts';
import { processRunConfigurationSchema } from './manifest.ts';
import { compilePolicySchema } from './policy-schema.ts';

export const processTemplates = [
  {template:'eventHandler',name:'Event handler',type:'form',description:'Read delivered events from standard input.'},
  {template:'commandMethods',name:'Command methods',type:'form',description:'Run a separate command for each stream or terminal method.'},
  {template:'persistentProcess',name:'Persistent process',type:'form',description:'Run a persistent service with optional automatic startup.'},
  {template:'proxyEvents',name:'Proxy events',type:'cli',description:'Forward matching events to methods using jq.'},
];
type Json = Record<string,any>;
type Context = {manifest?:any; file?:string; configuration?:string; readDenied?:boolean};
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
  eventHandler:{...object({...commandFields,mode:{enum:['oneShot','persistent']},concurrency:{}},['command','cwd','mode']),
    if:{properties:{mode:{const:'oneShot'}}},then:{properties:{concurrency:{type:'integer',minimum:1,maximum:20}},required:['concurrency']}},
};
const caller = {from:'parameters',select:'/caller'};
const autorun = {node:'.',events:['$.node.init','$.lifecycle.statusChanged','$.app.restarted','$.app.executors.failed']};
const field = (type:string,key:string,label:string,required=true) => ({type,key,label,required});
const warning = (text:string) => ({type:'paragraph',level:'warning',text});
const commandElements = [field('command','command','Command'),field('directory','cwd','Working directory'),field('env','env','Environment',false)];
const matches = compilePolicySchema(processRunConfigurationSchema);

function target(template:string,context:Context) {
  if (!Object.hasOwn(schemas,template)) throw Error('Unknown process form template');
  const raw=context.readDenied ? undefined : context.manifest;
  const base:Json=namedManifest(raw) ? structuredClone(raw) : {run:{}};
  const compatible = Object.keys(base.run).filter(key=>{
    const {templateData,...variant}=base.run[key];
    const {settings,executors}=variant;
    return matches(variant) && templateData?.template!=='proxyEvents' &&
      (template==='commandMethods' ? Object.values<any>(settings.features).some(f=>f.command) :
        !!settings.rpc && (template==='persistentProcess' ? executors.mode==='persistent' :
          !Object.values<any>(settings.features).some(f=>f.type==='method' && !f.command)));
  });
  let key = compatible.includes(context.configuration ?? '') ? context.configuration! :
    compatible.includes(template) ? template : compatible.length===1 ? compatible[0] : '';
  const old=key ? base.run[key] : undefined;
  if (!key) {
    key=template;
    for (let n=2; Object.hasOwn(base.run,key); n++) key=template+n;
  }
  return {base,key,old};
}

function readCommand(command:any,settings:Json,context:Context,options:Json,method:boolean,loss:Set<string>) {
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
  const cwd=command?.cwd ?? settings.cwd ?? (context.file ? '.' : '/');
  return {command:{command:literal(command?.command ?? ''),args:(command?.args ?? []).map(literal)},env,
    cwd:context.file ? resolve(dirname(context.file),cwd) : cwd};
}

export function processTemplateForm(template:string,manifest:any,context:Context={}) {
  const {old,base}=target(template,{...context,manifest});
  const loss=new Set<string>(), elements:any[]=[];
  if (context.readDenied) loss.add('The current manifest is unavailable. Applying replaces it using only this form.');
  else if (manifest && !namedManifest(manifest)) loss.add('Applying replaces the existing legacy manifest.');
  if (context.file) loss.add('Applying saves inline JSON and stops tracking the manifest file.');
  const settings=old?.settings ?? {};
  const command=(c:any,method=false)=>readCommand(c,settings,context,base.options ?? {},method,loss);
  let formData:Json;
  if (template==='commandMethods') {
    const newItem={name:'',description:'',terminal:false,pipe:true,...command(undefined,true)};
    const methods=Object.entries<any>(settings.features ?? {}).filter(([,f])=>f.command).map(([name,f])=>{
      if (!isDeepStrictEqual(f.schema,{input:{type:'object',maxProperties:0}}))
        loss.add('Applying replaces the input and output schemas of edited methods with an empty-object input.');
      return {name,description:f.description,terminal:!!f.terminal,pipe:!!f.pipe,...command(f.command,true)};
    });
    formData={methods:methods.length ? methods : [{...newItem,name:'run'}]};
    elements.push({type:'array',key:'methods',label:'Methods',required:true,newItem,addLabel:'Add method',item:{type:'object',elements:[
      field('text','name','Method name'),field('text','description','Description',false),field('checkbox','terminal','Terminal (PTY)',false),
      field('checkbox','pipe','Stream (pipes)',false),...commandElements]}});
  } else {
    formData=command(settings.rpc);
    elements.push(...commandElements);
    if (template==='eventHandler') {
      Object.assign(formData,{mode:old?.executors.mode ?? 'oneShot',concurrency:old?.executors.poolSize ?? 1});
      elements.push({...field('select','mode','Mode'),choices:[{value:'oneShot',label:'One-shot'},{value:'persistent',label:'Persistent'}]},
        {...field('number','concurrency','Concurrency'),minimum:1,maximum:20,visibleWhen:{select:'/mode',in:['oneShot']}});
      if (old && !settings.eventInput) loss.add('Applying changes the RPC command to an event input handler. Its stdout will be ignored.');
    } else {
      if (settings.eventInput) loss.add('Applying enables the JSONL request and reply protocol on command stdout.');
      formData.autorun=base.subscriptions?.some((s:any)=>isDeepStrictEqual(s,autorun)) ?? false;
      elements.push(field('checkbox','autorun','Autorun',false),{type:'paragraph',text:'Start on local events '+autorun.events.join(', ')+'.',
        visibleWhen:{select:'/autorun',in:[true]}});
    }
  }
  elements.push({type:'paragraph',text:'Configure personal event subscriptions separately on this APP.'});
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
  const options=Object.assign(Object.create(null),base.options);
  function command(row:any,path:string,method=false) {
    if (!isAbsolute(row.cwd)) throw Error(path+'/cwd must be an absolute path');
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
  const settings={features:{},...old?.settings};
  const mode=template==='persistentProcess' ? 'persistent' : template==='commandMethods' ? old?.executors.mode ?? 'oneShot' : data.mode;
  const executors=mode===old?.executors.mode ? {...old.executors} : {mode};
  if (template==='commandMethods') {
    const previous=settings.features;
    const features=Object.assign(Object.create(null),Object.fromEntries(Object.entries<any>(previous).filter(([,f])=>!f.command)));
    for (const [i,row] of data.methods.entries()) {
      const path='/methods/'+i;
      if (Object.hasOwn(features,row.name)) throw Error(path+'/name duplicates another feature name');
      features[row.name]={...(Object.hasOwn(previous,row.name) && previous[row.name]),type:'method',
        version:Object.hasOwn(previous,row.name) ? previous[row.name].version : '1',description:row.description ?? '',
        schema:{input:{type:'object',maxProperties:0}},terminal:!!row.terminal,pipe:!!row.pipe,command:command(row,path,true)};
    }
    settings.features=features;
  } else {
    settings.rpc=command(data,'');
    if (template==='eventHandler') {
      settings.eventInput=true;
      if (mode==='oneShot') executors.poolSize=data.concurrency;
    } else {
      delete settings.eventInput;
      const subscriptions=(base.subscriptions ?? []).filter((s:any)=>!isDeepStrictEqual(s,autorun));
      if (data.autorun) subscriptions.push(structuredClone(autorun));
      if (base.subscriptions || subscriptions.length) base.subscriptions=subscriptions;
    }
  }
  const variant={settings,executors};
  base.run[key]={...old,...variant};
  if (Object.keys(options).length) base.options={...options};
  validateNamedManifest(base);
  if (!matches(variant)) throw Error('Generated process configuration exceeds runner limits');
  return base;
}
