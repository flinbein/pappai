import {compilePolicySchema} from './policy-schema.ts';
import {record} from './manifest-pattern.ts';

export type RunPair = {configuration:string; runner:string};
type Declaration = {type:'text'|'enum';label?:string;secret?:boolean;required?:boolean;values?:string[];default?:string};
export type Declarations = Record<string,Declaration>;
export type StoredOptions = Record<string,{value:string;secret:boolean}>;
const name = {type:'string',minLength:1,maxLength:128,pattern:'^[A-Za-z0-9_.-]+$'};
const option = {type:'object',additionalProperties:false,required:['type'],properties:{
  type:{enum:['text','enum']},label:{type:'string'},secret:{type:'boolean'},required:{type:'boolean'},
  values:{type:'array',minItems:1,uniqueItems:true,items:{type:'string'}},default:{type:'string'},
},allOf:[
  {if:{properties:{type:{const:'enum'}}},then:{properties:{values:{}},required:['values']},else:{properties:{values:false}}},
  {if:{properties:{secret:{const:true}},required:['secret']},then:{properties:{default:false}}},
]};
export const optionsSchema = {type:'object',maxProperties:256,propertyNames:name,additionalProperties:option,
  description:'APP option declarations. Enum options require values, and their default must be one of those values. Secret options cannot have defaults. Save actual values through $.app.options.set.'};
export const namedManifestSchema = {type:'object',maxProperties:64,propertyNames:name,
  description:'A dictionary of named APP configurations. Each entry contains runner settings and optional APP option declarations.',
  additionalProperties:{
  type:'object',required:['settings'],additionalProperties:false,properties:{settings:{type:'object'},options:optionsSchema},
}};
export function configurationDictionary(value: unknown): boolean {
  return compilePolicySchema(namedManifestSchema)(value);
}
function valid(declaration:Declaration,value:unknown) {
  return typeof value==='string' && (declaration.type==='text' || declaration.values?.includes(value));
}
export function validateNamedManifest(value:any) {
  if (!configurationDictionary(value)) throw Error('Invalid named manifest');
  for (const variant of Object.values<any>(value)) validateDeclarations(variant.options ?? {});
}

function validateDeclarations(declarations: Declarations) {
  for (const field of Object.values(declarations)) {
    if ((field.type==='enum')!==Array.isArray(field.values) || field.default!==undefined &&
      (field.secret || !valid(field,field.default))) throw Error('Invalid option declaration or default');
  }
}

export function runnerOptionDeclarations(value:unknown):Declarations {
  if (!compilePolicySchema(optionsSchema)(value)) throw Error('Invalid runner option declarations');
  const declarations=value as Declarations;
  validateDeclarations(declarations);
  return declarations;
}
export function optionState(declarations:Declarations,saved:StoredOptions) {
  const keys=new Set([...Object.keys(declarations),...Object.keys(saved)]);
  return Object.fromEntries([...keys].map(key=>{
    const field=Object.hasOwn(declarations,key) ? declarations[key] : undefined;
    const local=Object.hasOwn(saved,key) ? saved[key] : undefined;
    const secret=!!(field?.secret || local?.secret);
    const invalid=!!(field && local && (!valid(field,local.value) || local.secret && !field.secret));
    const value=local?.value ?? field?.default;
    return [key,{...field,declared:!!field,secret,required:!!field?.required,set:!!local,invalid,
      ...(!secret && value!==undefined && {value})}];
  }));
}
export function launchOptions(declarations:Declarations,saved:StoredOptions) {
  const values:Record<string,string>=Object.create(null);
  for (const [key,state] of Object.entries(optionState(declarations,saved))) {
    if (!state.declared) continue;
    if (state.invalid || state.required && !state.set) throw Error('APP option requires configuration: '+key);
    const value=state.set ? saved[key].value : declarations[key].default;
    if (value!==undefined) values[key]=value;
  }
  return values;
}
export function setOptions(declarations:Declarations,saved:StoredOptions,values:Record<string,unknown>) {
  if (!record(values)) throw Error('Expected option values');
  for (const [key,value] of Object.entries(values)) {
    const field=Object.hasOwn(declarations,key) ? declarations[key] : undefined;
    if (!field || !valid(field,value)) throw Error('Invalid APP option: '+key);
    if (Object.hasOwn(saved,key) && saved[key].secret && !field.secret) throw Error('Unset the saved secret before writing a public value');
    Object.defineProperty(saved,key,{enumerable:true,configurable:true,writable:true,value:{value,secret:!!field.secret}});
  }
}
