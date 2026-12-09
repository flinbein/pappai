import type {Declarations} from './manifest-options.ts';

type Schema = Record<string,any>;

function settingsBranch(schema:Schema):Schema|undefined {
  const {properties, $defs}=schema;
  if (properties?.settings && Object.keys(properties).length===1)
    return {...properties.settings,...($defs && {$defs:{...$defs,...properties.settings.$defs}})};
  for (const keyword of ['oneOf','anyOf']) {
    if (!Array.isArray(schema[keyword])) continue;
    const branches=schema[keyword].map(settingsBranch).filter(Boolean);
    if (branches.length===1) return branches[0];
    if (branches.length>1) return {[keyword]:branches};
  }
}

export function describeRunnerManifest(runner:string, declared:Schema,
    documentation?:string, providedOptions:Declarations={}) {
  const settings=settingsBranch(declared);
  if (!settings) throw Error('Runner does not provide an APP settings schema');
  const schema={
    $schema:'https://json-schema.org/draft/2020-12/schema',
    ...settings,
    ...((declared.$defs || settings.$defs) && {$defs:{...declared.$defs,...settings.$defs}}),
    ...(declared.examples && {examples:declared.examples.flatMap((example:Schema)=>example.settings ? [example.settings] : [])}),
  };
  const doc=[
    '# Write an APP manifest',
    'The returned schema validates the settings of one named configuration. Place these settings under a name of your choice, for example `{"main":{"settings":<settings>}}`. The configuration may declare `options` alongside `settings`.',
    'Create an APP with `$.children.createApp({name})` on its parent. On the APP, save inline JSON with `$.app.manifest.set({source:{manifest}})` or reference an absolute file with `$.app.manifest.set({source:{file}})`. The APP must be able to read a file source. Use `$.app.runnerConfiguration.list({})` to check compatible pairs and `$.app.runnerConfiguration.set({configuration,runner})` to choose one. The installed runner name for this schema is `'+runner+'`.',
    'Use `$.app.options.set({values})` for option values. Keep secrets in options marked `secret` and reference them through Patterns where supported. For a Pattern, `{"from":"options","select":"/name"}` reads an option. `from` can also be `parameters` or `configuration` (the `settings` object). `select` is a JSON Pointer. Strings pass through unchanged and other JSON values are serialized. A missing optional option expands to an empty string. A selection from `configuration` can use `resolve:true` to evaluate the selected Pattern. Use `{"value":"Hello {{name}}","replace":{"name":{"from":"options","select":"/name"}}}` for text replacement.',
    Object.keys(providedOptions).length ? 'The runner supplies these option declarations. Reference them directly and omit them from your own declarations.\n\n```json\n'+JSON.stringify(providedOptions,null,2)+'\n```' : undefined,
    documentation,
    'The controller also checks permissions, option references, and runner rules that depend on multiple fields or the workspace. Check the applied configuration and supply required options before starting the APP with `$.lifecycle.start({})`.',
  ].filter(Boolean).join('\n\n');
  return {runner,format:'dictionary',schema,doc};
}

export const processManifestDocumentation = [
  '## Process runner',
  'Declare public methods and events under `settings.features`. A document entry groups features by name. Give each method exactly one handler: a `triggers[].method` entry for a temporary process or a name in `persistent.<name>.methods` for a persistent process. Use `schema.input`, `schema.output`, and `schema.data` on the applicable feature.',
  'A temporary trigger launches its `run.command` with optional `args`, `env`, `cwd`, `maxLifetimeMs` and named `subscriptions`. Use an absolute working directory for inline manifests. File manifests can use paths relative to their directory. Set `queue.slots` to bound the number of temporary processes running at once.',
  'Event triggers select the sender with `node` and the event with `events`. Examples include `"topic.changed"`, `["!$.**",true]` and `{"topic.changed": { "type":"object" }}` to validate its data. Every matching trigger can launch work. A named subscription delivers matching future events to its executor. Use Patterns with `/input` for method arguments, `/data` for event data, and `/caller` for the sender.',
  'For a JSON method, set `input.stdin` to a Pattern or a list of Patterns concatenated as text. Use `response:{"stdout":"text"}` or `response:{"stdout":"json"}` to return stdout. Alternatively set `input.rpc:true` to deliver the invocation over the dedicated pappai socket and use `response:"rpc"` for its reply. For a CLI method declare `pipe:true` or `terminal:true` and use `response:"stdio"` to connect the client to the process streams. Pass invocation parameters through args or env in that case. A CLI method with `response:"rpc"` can receive its configured stdin text and complete over the socket.',
  'Use `settings.persistent` for named long-running processes. `autorun:true` launches a process automatically. A matching method or event can wake a stopped process. The process handles calls through the pappai socket. Each new executor starts with the subscriptions declared in its launch settings. At most one process may enable `http:true` to own the APP HTTP socket.',
].join('\n\n');
