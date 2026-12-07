import {optionsSchema, type Declarations} from './manifest-options.ts';

type Schema = Record<string,any>;

// A runner registers a closed schema for the payload it receives. The controller
// strips configuration options before matching that schema or invoking the runner.
function allowOptions(schema:Schema):Schema {
  const result={...schema};
  if (schema.type==='object' && schema.additionalProperties===false)
    result.properties={...schema.properties,options:{}};
  for (const key of ['oneOf','anyOf']) {
    if (Array.isArray(schema[key])) result[key]=schema[key].map(allowOptions);
  }
  return result;
}

export function describeRunnerManifest(runner:string, declared:Schema, instances:boolean,
    documentation?:string, providedOptions:Declarations={}) {
  const format=instances ? 'dictionary' : 'legacyRun';
  const base=instances ? allowOptions(declared) : declared;
  const shape=instances
    ? {type:'object',properties:{settings:{type:'object'},options:optionsSchema},required:['settings'],additionalProperties:false}
    : {type:'object',properties:{settings:{type:'object'},executors:{type:'object'}},required:['settings','executors']};
  const schema={
    $schema:'https://json-schema.org/draft/2020-12/schema',
    ...base,
    allOf:[...(base.allOf ?? []),shape],
  };
  const doc=[
    '# Write an APP manifest',
    'The returned schema validates one configuration entry. '+
      (instances
        ? 'Place it under a name of your choice at the manifest root, for example `{"main": <configuration>}`. The entry contains `settings` and may declare `options`.'
        : 'Place it under a name in the legacy `run` dictionary, for example `{"run":{"main": <configuration>}}`. The entry contains `settings` and `executors`. Declare shared options beside `run`.'),
    'Create an APP with `$.children.createApp({name})` on its parent. On the APP, save inline JSON with `$.app.manifest.set({source:{manifest}})` or reference an absolute file with `$.app.manifest.set({source:{file}})`. The APP must be able to read a file source. Use `$.app.runnerConfiguration.list({})` to check compatible pairs and `$.app.runnerConfiguration.set({configuration,runner})` to choose one. The installed runner name for this schema is `'+runner+'`.',
    'Use `$.app.options.set({values})` for option values. Keep secrets in options marked `secret` and reference them through Patterns where supported. For a Pattern, `{"from":"options","select":"/name"}` reads an option. `from` can also be `parameters` or `configuration` (the `settings` object). `select` is a JSON Pointer. Strings pass through unchanged and other JSON values are serialized. A missing optional option expands to an empty string. A selection from `configuration` can use `resolve:true` to evaluate the selected Pattern. Use `{"value":"Hello {{name}}","replace":{"name":{"from":"options","select":"/name"}}}` for text replacement.',
    Object.keys(providedOptions).length ? 'The runner supplies these option declarations. Reference them directly and omit them from your own declarations.\n\n```json\n'+JSON.stringify(providedOptions,null,2)+'\n```' : undefined,
    documentation,
    'The controller also checks permissions, option references, and runner rules that depend on multiple fields or the workspace. Check the applied configuration and supply required options before starting the APP with `$.lifecycle.start({})`.',
  ].filter(Boolean).join('\n\n');
  return {runner,format,schema,doc};
}

export const processManifestDocumentation = [
  '## Process runner',
  'Declare public methods and events under `settings.features`. A document entry groups features by name. Give each method exactly one handler: a `triggers[].method` entry for a temporary process or a name in `persistent.<name>.methods` for a persistent process. Use `schema.input`, `schema.output`, and `schema.data` on the applicable feature.',
  'A temporary trigger launches its `run.command` with optional `args`, `env`, `cwd`, `maxLifetimeMs` and named `subscriptions`. Use an absolute working directory for inline manifests. File manifests can use paths relative to their directory. Set `queue.slots` to bound the number of temporary processes running at once.',
  'Event triggers select the sender with `node` and the event with `events`. Examples include `"topic.changed"`, `["!$.**",true]` and `{"topic.changed": { "type":"object" }}` to validate its data. Every matching trigger can launch work. A named subscription delivers matching future events to its executor. Use Patterns with `/input` for method arguments, `/data` for event data, and `/caller` for the sender.',
  'For a JSON method, set `input.stdin` to a Pattern or a list of Patterns concatenated as text. Use `response:{"stdout":"text"}` or `response:{"stdout":"json"}` to return stdout. Alternatively set `input.rpc:true` to deliver the invocation over the dedicated pappai socket and use `response:"rpc"` for its reply. For a CLI method declare `pipe:true` or `terminal:true` and use `response:"stdio"` to connect the client to the process streams. Pass invocation parameters through args or env in that case. A CLI method with `response:"rpc"` can receive its configured stdin text and complete over the socket.',
  'Use `settings.persistent` for named long-running processes. `autorun:true` launches a process automatically. A matching method or event can wake a stopped process. The process handles calls through the pappai socket. Each new executor starts with the subscriptions declared in its launch settings. At most one process may enable `http:true` to own the APP HTTP socket.',
].join('\n\n');
