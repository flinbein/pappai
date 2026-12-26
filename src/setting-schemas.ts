// Descriptive JSON Schemas of permission rules and the APP manifest, published in `help` so clients can build forms.
// The controller does not validate with them: src/rules.ts and src/manifest.ts check every value, including what a
// schema cannot express (selectors, substitutions, cross-field rules). tests/setting-schemas.test.ts keeps them in
// step: every value those checks accept must match these schemas.
const bool = {type: 'boolean'};
const pattern = {type: 'string', minLength: 1};
const selectorPath = {type: 'string', minLength: 1, description: 'A node ID, ~, @ or a path such as ./** (a leading ! excludes)'};
const selector = {anyOf: [bool, selectorPath, {type: 'array', items: {anyOf: [selectorPath, {const: true}]}}]};
const nameRule = {anyOf: [
  bool,
  pattern,
  {type: 'array', items: {anyOf: [pattern, {const: true}]}},
  {type: 'object', additionalProperties: {anyOf: [bool, {type: 'object'}]}, description: 'Name patterns mapped to JSON Schemas of the input'},
]};

export const ruleSchema = {
  type: 'object',
  properties: {
    node: selector, deny: bool, methods: nameRule, events: nameRule, readOnly: bool, discover: bool, checkPermissions: bool,
    lease: {anyOf: [bool, {type: 'object'}]}, membership: bool, network: bool, http: bool,
  },
  additionalProperties: false,
};
export const permissionsSchema = {anyOf: [{type: 'null'}, {type: 'array', items: ruleSchema}]};

const timeout = {anyOf: [{type: 'integer', minimum: 1}, {type: 'null'}]};
const handlerSchema = {
  type: 'object',
  required: ['run'],
  properties: {
    run: {
      type: 'object', required: ['command'],
      properties: {
        command: {type: 'string', minLength: 1, description: 'A literal path'},
        args: {type: 'array', items: {}}, env: {type: 'object', additionalProperties: {}}, cwd: {type: 'string'}, stdin: {},
        stdout: {enum: ['json', 'text']}, tempFiles: {type: 'object', additionalProperties: {}},
      },
      additionalProperties: false,
    },
    persistent: bool, autorun: bool, http: bool,
    subscriptions: {type: 'object', additionalProperties: {type: 'object', properties: {node: {}, events: {}}, additionalProperties: false}},
    concurrency: {type: 'integer', minimum: 1}, queue: {type: 'integer', minimum: 0}, timeoutMs: timeout, onFailure: {enum: ['error']},
    inheritEnv: {anyOf: [bool, {type: 'array', items: {type: 'string'}}]},
  },
  additionalProperties: false,
};
const featureSchema = {
  type: 'object',
  required: ['type', 'description'],
  properties: {
    type: {enum: ['method', 'event', 'document']}, handler: {type: 'string'}, description: {type: 'string'}, doc: {type: 'string', description: 'Markdown shown by help with doc: true'},
    version: {type: 'string'}, readOnly: bool,
    lease: {anyOf: [{const: true}, {type: 'string', minLength: 1}], description: 'The method accepts a lease for one call; a text says what to pass'},
    schema: {type: 'object', properties: {input: {}, result: {}, data: {}}, additionalProperties: false},
    streams: {type: 'object', properties: {stdin: {enum: ['optional', 'required']}, stdout: {enum: ['optional', 'required']},
      terminal: {enum: ['optional', 'required']}}, additionalProperties: false},
    timeoutMs: timeout,
  },
  additionalProperties: false,
};
export const manifestSchema = {
  type: 'object',
  properties: {handlers: {type: 'object', additionalProperties: handlerSchema}, features: {type: 'object', additionalProperties: featureSchema}},
  additionalProperties: false,
};
