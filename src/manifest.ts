import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { patternDefinition } from './manifest-pattern.ts';
import { compilePolicySchema } from './policy-schema.ts';
import { processInstanceConfigurationSchema } from './process-configuration.ts';

const ajv = new Ajv2020({ strict: true, addUsedSchema: false, ownProperties: true });
addFormats(ajv);

const schemaSlot = { anyOf: [{ type: 'object' }, { type: 'boolean' }] };
const sharedSettings = {
  features: {
    type: 'object',
    maxProperties: 512,
    propertyNames: { pattern: '^[A-Za-z0-9_-]+(\\.[A-Za-z0-9_-]+)*$' },
    additionalProperties: {
      type: 'object',
      required: ['description', 'version'],
      additionalProperties: false,
      properties: {
        // Older saved manifests may explicitly spell a document "doc".
        type: { enum: ['document', 'doc', 'method', 'event'] },
        terminal: {type:'boolean'}, pipe: {type:'boolean'},
        description: { type: 'string', maxLength: 255 },
        version: { type: 'string', minLength: 1 },
        doc: { type: 'string' },
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { input: schemaSlot, output: schemaSlot, data: schemaSlot },
        },
      },
    },
  },
};
const appliedSchema = {
  type:'object', required:['run'],
  properties:{run:{type:'object', required:['type','settings'],properties:{
    type:{type:'string',pattern:'^[a-z][a-z0-9_-]{0,63}$'}, settings:{type:'object',properties:sharedSettings},
  }}},
};
type Applied={run:{type:string;settings:{features?:Record<string,any>}}};
export const processRunConfigurationSchema = {
  $defs:{pattern:patternDefinition},
  examples:[{settings:{
    cwd:'/',
    features:{echo:{type:'method',version:'1',description:'Return the supplied JSON.',schema:{input:{type:'object'},output:{type:'object'}}}},
    triggers:[{method:'echo',run:{command:'/bin/cat'},
      input:{stdin:[{from:'parameters',select:'/input'}, '\n']},response:{stdout:'json'}}],
  }}],
  ...processInstanceConfigurationSchema(sharedSettings.features),
};
const validate = ajv.compile<Applied>(appliedSchema);

export function compileSchema(value: any) {
  return value === undefined ? undefined : compilePolicySchema(value);
}
export function prepare(source: any) {
  if (!validate(source)) throw Error('Invalid applied manifest: ' + ajv.errorsText(validate.errors));
  const {type:runnerType,settings}=source.run;
  const features = new Map<
    string,
    {
      description: string;
      version: string;
      type: string;
      doc?: string;
      schema?: any;
      input?: ReturnType<typeof compileSchema>;
      output?: ReturnType<typeof compileSchema>;
      data?: ReturnType<typeof compileSchema>;
      terminal?: boolean; pipe?: boolean;
    }
  >();
  for (const [name, entry] of Object.entries<any>(settings.features ?? {})) {
    const fields = entry.type === 'event' ? ['data'] : entry.type === 'method' ? ['input','output'] : [];
    if (entry.type!=='method' && ('terminal' in entry || 'pipe' in entry))
      throw Error('Stream capabilities require a method');
    if (entry.schema && (!fields.length || Object.keys(entry.schema).some(key => !fields.includes(key))))
      throw Error('Invalid schema for feature type');
    features.set(name, {
      ...entry,
      type: entry.type === 'doc' ? 'document' : entry.type ?? 'document',
      input: compileSchema(entry.schema?.input),
      output: compileSchema(entry.schema?.output),
      data: compileSchema(entry.schema?.data),
    });
  }
  return {features,runnerType};
}
