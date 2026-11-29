import {spawnSync} from 'node:child_process';
import {manifestFor, restore, suggestions} from './model.mjs';

export function rpc(...args) {
  const p = spawnSync('/usr/local/bin/pappai', args, {encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024});
  if (p.status !== 0) throw Error(p.stderr?.trim() || p.error?.message || 'Controller request failed');
  return JSON.parse(p.stdout);
}

export function session(app, runner, request = rpc) {
  const call = (method, data = {}) => request('call', app, method, JSON.stringify(data));
  const warnings = [];
  let rules = [], choices = [], base = {run: {}}, key = 'proxyEvents';
  try {
    const source = call('$.app.manifest.get');
    let manifest = source.manifest;
    if (source.file) {
      warnings.push('Applying an inline manifest stops watching ' + source.file + '.');
      manifest = call('$.app.manifest.get', {resolve: true}).manifest;
    }
    if (manifest?.run && typeof manifest.run.type !== 'string') {
      const entries = Object.entries(manifest.run).filter(([name, variant]) => restore({run: {[name]: variant}}) !== undefined);
      let match = entries.find(([name]) => name === key) ?? entries[0];
      if (entries.length > 1) {
        try {
          const selected = call('$.app.runnerConfiguration.get').selected;
          match = entries.find(([name]) => name === selected?.configuration) ?? match;
        } catch { /* The current pair is optional when opening the editor. */ }
      }
      if (!source.file) base = manifest;
      else if (manifest.subscriptions) base.subscriptions = manifest.subscriptions;
      if (match) {
        key = match[0];
        rules = restore({run: {[key]: match[1]}});
        warnings.push('Apply regenerates the settings and executor configuration for ' + key + '.');
      } else {
        for (let n = 2; Object.hasOwn(base.run, key); n++) key = 'proxyEvents' + n;
      }
      if (source.file) warnings.push('The inline manifest retains the proxy rules and manifest subscriptions only.');
    } else if (manifest) warnings.push('Apply replaces the existing legacy manifest.');
  } catch (e) { warnings.push('Could not read the existing manifest. Apply replaces it. ' + e.message); }
  try { choices = suggestions(call('$.subscriptions.get').subscriptions); }
  catch (e) { warnings.push('Subscription suggestions unavailable. ' + e.message); }
  return {
    rules, warnings, choices,
    nodes: () => request('discover').map(n => ({label: n.name + ' · ' + n.id, value: n.id})),
    methods: target => Object.entries(request('help', target, '**'))
      .filter(([, feature]) => feature.type === 'method' && !feature.pipe && !feature.terminal)
      .map(([name]) => ({label: name, value: name})),
    generate() {
      const variant = manifestFor(rules).run.proxyEvents;
      return {...base, run: {...base.run, [key]: variant}};
    },
    applyWarning() {
      try {
        const {status} = call('$.lifecycle.get');
        return status === 'working' || status === 'stopping' ? 'The APP is ' + status + '. Active executors may keep their current settings.' : '';
      } catch (e) { return 'Could not check the current APP status. ' + e.message; }
    },
    apply(manifest) {
      call('$.app.manifest.set', {source: {manifest}});
      // A successful write remains successful when pair inspection/selection
      // is unavailable. Preserve an existing compatible choice.
      try {
        const {selected} = call('$.app.runnerConfiguration.get');
        const {pairs} = call('$.app.runnerConfiguration.list');
        if (!pairs.some(p => p.runner === selected?.runner && p.configuration === selected?.configuration)) {
          const preferred = pairs.filter(p => p.runner === runner);
          if (preferred.length === 1) call('$.app.runnerConfiguration.set', preferred[0]);
          else return 'Manifest saved. Choose a runner configuration.';
        }
      } catch (e) { return 'Manifest saved. Check runner selection. ' + e.message; }
      return 'Manifest saved.';
    }
  };
}
