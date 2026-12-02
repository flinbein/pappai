import {spawnSync} from 'node:child_process';

const keys = ['name', 'when', 'target', 'method', 'data'];
export const blankRule = () => ({name: 'New rule', when: 'true', target: '', method: '', data: '.data'});

// jq inherits the setup sandbox, but only receives the sample on stdin. Bound
// CPU, memory and output separately so a runaway filter cannot freeze the TUI.
function jq(program, input = '') {
  const launcher = [
    'import os,resource,sys',
    'resource.setrlimit(resource.RLIMIT_AS,(134217728,134217728))',
    'resource.setrlimit(resource.RLIMIT_CPU,(2,2))',
    'os.execve("/usr/bin/jq",["jq","-c","-L","/dev/null",sys.argv[1]],{})'
  ].join('\n');
  const result = spawnSync('/usr/bin/python3', ['-I', '-c', launcher, program], {
    cwd: '/', env: {}, encoding: 'utf8', input, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024
  });
  if (result.status !== 0 || result.error) {
    throw Error(result.stderr?.trim().slice(0, 2048) || result.error?.message || 'jq exceeded its resource limit');
  }
  return result.stdout.trim();
}

function checkRules(rules) {
  if (!Array.isArray(rules)) throw Error('Invalid rules array');
  for (const [i, rule] of rules.entries()) {
    for (const key of keys) {
      if (!rule || typeof rule[key] !== 'string' || !rule[key].trim()) throw Error(`Rule ${i + 1} requires ${key}`);
    }
    if (!/^(~|[\w-]+)$/.test(rule.target)) throw Error(`${rule.name}: enter a target node ID`);
    if (!/^[\w$-]+(?:\.[\w$-]+)*$/.test(rule.method)) throw Error(`${rule.name}: enter an exact method name`);
    // Compile each filter on its own before embedding it. In particular, a
    // fragment cannot close our grouping and inject another routing branch.
    for (const key of ['when', 'data']) {
      try { jq('\n' + rule[key]); } catch (error) { throw Error(`${rule.name} / ${key}: ${error.message}`); }
    }
  }
}

// Keep protocol input outside user filters. A filter cannot consume the reply
// or a second event. A newline on either side terminates trailing jq comments.
function routeProgram(rules) {
  let chain = 'empty';
  for (const rule of [...rules].reverse()) {
    const meta = JSON.stringify({rule: rule.name, node: rule.target, method: rule.method});
    const checked = (field, guard = '') => {
      const prefix = JSON.stringify(rule.name + ' / ' + field + ': ');
      return '(try (one((\n' + rule[field] + '\n))' + guard + ') catch error(' + prefix + ' + tostring))';
    };
    const condition = checked('when', ' | if type=="boolean" then . else error("Expected a boolean condition") end');
    const payload = checked('data');
    chain = 'if ' + condition + ' then (' +
      payload + ' as $data | ' + meta + ' + {data:$data}) else (' + chain + ') end';
  }
  return 'def route: def input: error("Only the delivered event is available"); def inputs: empty; ' +
    'def halt: error("A routing filter cannot halt"); def halt_error: halt; def halt_error(code): halt; ' +
    'def one(f): [limit(2;f)] | if length==1 then .[0] else error("Expected exactly one jq value") end; ' + chain + ';\n';
}

export function proxyProgram(rules) {
  return routeProgram(rules) + 'input | route | {id:"forward",method:"call",params:del(.rule)} | ' +
    '(., (input | if .id=="forward" and has("result") then empty else error(.error // "Invalid call reply") end))';
}

export function manifestFor(rules) {
  checkRules(rules);
  const program = proxyProgram(rules);
  jq(program); // Compile the complete program without an input record.
  return {run: {proxyEvents: {settings: {rpc: {command: 'jq', cwd: '/', args: ['-nc', '--unbuffered', program]}, features: {}},
    templateData: {template: 'proxyEvents', version: 1, rules: structuredClone(rules)}, executors: {mode: 'oneShot', poolSize: 1}}}};
}

export function preview(rules, sample) {
  checkRules(rules);
  const event = JSON.parse(sample);
  if (!event || typeof event !== 'object' || typeof event.event !== 'string') throw Error('Expected a JSON event record with an event name');
  const output = jq(routeProgram(rules) + 'route', JSON.stringify(event));
  return output ? JSON.parse(output) : null;
}

export function restore(manifest) {
  const entry = Object.values(manifest?.run ?? {}).find(entry =>
    entry?.templateData?.template === 'proxyEvents' && entry.templateData.version === 1);
  const rules = entry?.templateData.rules;
  if (!Array.isArray(rules) || !rules.every(rule => keys.every(key => typeof rule?.[key] === 'string'))) return undefined;
  return rules.map(rule => Object.fromEntries(keys.map(key => [key, rule[key]])));
}

export function suggestions(subscriptions) {
  const choices = new Map();
  for (const rule of subscriptions) {
    if (rule.enabled === false || rule.deny) continue;
    const events = rule.events && typeof rule.events === 'object' && !Array.isArray(rule.events) ? Object.keys(rule.events) : rule.events;
    for (const [field, values, exact] of [['from', rule.node, /^(~|[\w-]+)$/], ['event', events, /^[\w$-]+(?:\.[\w$-]+)*$/]]) {
      for (const value of [values ?? true].flat()) {
        const filter = typeof value === 'string' && exact.test(value) ? '.' + field + ' == ' + JSON.stringify(value) : null;
        const label = filter ?? field + ' selector: ' + JSON.stringify(value);
        choices.set(label, {label, filter});
      }
    }
  }
  return [...choices.values()];
}
