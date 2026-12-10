import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateNamedManifest, type StoredOptions } from './manifest-options.ts';
import { record } from './manifest-pattern.ts';
import type { NodeRecord, Store } from './store.ts';

type CloneOptions = {
  fileManifest?: (node: NodeRecord) => unknown;
  isCodexRunner?: (runner: string) => boolean;
};
type NodeIds = ReadonlyMap<string, string>;

function remapSelector(selector: unknown, ids: NodeIds): unknown {
  if (Array.isArray(selector)) return selector.map(token => remapSelector(token, ids));
  if (typeof selector !== 'string') return selector;
  const match = /^(!?)([\w-]+)((?:\/(?:\.|\.\.|\*\*?|&))*)$/.exec(selector);
  if (!match) return selector;
  const copy = ids.get(match[2]);
  return copy ? match[1] + copy + match[3] : selector;
}

function rewriteSchema(schema: unknown, ids: NodeIds) {
  if (!record(schema)) return;
  if (Object.hasOwn(schema, 'node')) schema.node = remapSelector(schema.node, ids);
  for (const key of ['$defs','definitions','properties','patternProperties','dependentSchemas']) {
    if (record(schema[key])) for (const child of Object.values(schema[key])) rewriteSchema(child, ids);
  }
  for (const key of ['not','if','then','else','items','contains','additionalProperties','propertyNames',
    'unevaluatedItems','unevaluatedProperties','contentSchema']) rewriteSchema(schema[key], ids);
  for (const key of ['allOf','oneOf','anyOf','prefixItems']) {
    if (Array.isArray(schema[key])) for (const child of schema[key]) rewriteSchema(child, ids);
  }
}

function rewritePermissions(rules: unknown, ids: NodeIds) {
  if (!Array.isArray(rules)) return;
  for (const rule of rules) {
    if (Object.hasOwn(rule, 'node')) rule.node = remapSelector(rule.node, ids);
    for (const key of ['methods','events']) {
      if (!record(rule[key])) continue;
      for (const schemas of Object.values(rule[key])) {
        for (const schema of Array.isArray(schemas) ? schemas : [schemas]) rewriteSchema(schema, ids);
      }
    }
  }
}

function cleanVariant(variant: unknown, ids: NodeIds) {
  if (!record(variant) || !record(variant.settings)) return;
  const settings = variant.settings;
  const rewriteFilter = (filter: unknown) => {
    if (!record(filter)) return;
    if (Object.hasOwn(filter, 'node')) filter.node = remapSelector(filter.node, ids);
    if (record(filter.events)) for (const schema of Object.values(filter.events)) rewriteSchema(schema, ids);
  };
  const rewriteNamed = (subscriptions: unknown) => {
    if (record(subscriptions)) for (const filter of Object.values(subscriptions)) rewriteFilter(filter);
  };
  rewriteNamed(settings.subscriptions);
  if (record(settings.persistent)) for (const process of Object.values(settings.persistent)) {
    if (record(process)) rewriteNamed(process.subscriptions);
  }
  if (Array.isArray(settings.triggers)) for (const trigger of settings.triggers) {
    rewriteFilter(trigger);
    if (record(trigger?.run)) rewriteNamed(trigger.run.subscriptions);
  }
  if (record(settings.features)) for (const feature of Object.values(settings.features)) {
    if (record(feature) && record(feature.schema)) for (const schema of Object.values(feature.schema)) rewriteSchema(schema, ids);
  }
}

function cleanManifest(input: unknown, ids: NodeIds) {
  const manifest = structuredClone(input);
  if (record(manifest)) for (const variant of Object.values(manifest)) cleanVariant(variant, ids);
  return manifest;
}

function resolveWorkingDirectories(raw: Record<string, any>, file: string, selected: string, sourceIsProcessOrCodex: boolean) {
  const base = dirname(file);
  const resolveCwd = (value: unknown) => {
    if (record(value) && typeof value.cwd === 'string') value.cwd = resolve(base,value.cwd);
  };
  for (const [name, variant] of Object.entries(raw)) {
    if (!record(variant) || !record(variant.settings)) continue;
    const settings = variant.settings;
    resolveCwd(settings);
    if (name === selected && sourceIsProcessOrCodex && settings.cwd === undefined) settings.cwd=base;
    if (record(settings.persistent)) for (const executor of Object.values(settings.persistent)) resolveCwd(executor);
    if (Array.isArray(settings.triggers)) for (const trigger of settings.triggers) resolveCwd(trigger?.run);
  }
}

function copyApp(store: Store, node: NodeRecord, ids: NodeIds, options: CloneOptions, sources: boolean, choices: boolean) {
  const copyId = ids.get(node.id)!;
  const sourceRow = sources && store.db.prepare('SELECT source FROM manifest_sources WHERE appId=?').get(node.id);
  const choice = choices && store.db.prepare('SELECT configuration,runner,options FROM app_run_choices WHERE appId=?').get(node.id);
  const source = sourceRow ? JSON.parse(String(sourceRow.source)) : undefined;
  let applied: any = structuredClone(node.manifest);
  cleanVariant(applied?.template, ids);
  if (record(applied?.run?.settings)) cleanVariant(applied.run, ids);
  let raw: any;
  if (typeof source?.file === 'string') {
    // An inline snapshot cannot reacquire secret values from a subsequent file read.
    if (!options.fileManifest) throw Error('Cannot snapshot APP file manifest');
    raw = cleanManifest(options.fileManifest(node), ids);
    validateNamedManifest(raw);
    const selected = String((choice && choice.configuration) || applied?.configuration || '');
    const runner = String((choice && choice.runner) || applied?.run?.type || '');
    const relativeDirectory = runner === 'process' || (options.isCodexRunner?.(runner) ?? runner === 'codex');
    resolveWorkingDirectories(raw, source.file, selected, relativeDirectory);
    if (record(applied?.template)) {
      const previous = {[selected]:applied.template};
      resolveWorkingDirectories(previous, source.file, selected, relativeDirectory);
      if (!Object.hasOwn(raw,selected) || !isDeepStrictEqual(applied.template,raw[selected]))
        applied = {configuration:'',run:{type:'unconfigured',settings:{features:{}}},executors:{mode:'oneShot'}};
    }
  } else if (sourceRow) {
    if (!record(source?.manifest)) throw Error('Cannot snapshot APP inline manifest');
    raw = cleanManifest(source.manifest, ids);
    validateNamedManifest(raw);
  }
  if (sourceRow) {
    store.db.prepare('INSERT INTO manifest_sources(appId,source,allowLinks) VALUES(?,?,0)')
      .run(copyId, JSON.stringify({manifest:raw,...(source.templates && {templates:source.templates})}));
  }
  if (choice) {
    const saved = JSON.parse(String(choice.options)) as StoredOptions;
    const declarations = raw?.[String(choice.configuration)]?.options ?? applied?.template?.options ?? {};
    const publicOptions = Object.fromEntries(Object.entries(saved)
      .filter(([key, option]) => option.secret === false && typeof option.value === 'string' &&
        (!Object.hasOwn(declarations,key) || !declarations[key]?.secret))
      .map(([key, option]) => [key, {value:option.value, secret:false}]));
    const {configuration,runner} = choice;
    const authority = configuration && runner ? JSON.stringify({clone:{configuration,runner}}) : null;
    store.db.prepare('INSERT INTO app_run_choices(appId,configuration,runner,authority,options) VALUES(?,?,?,?,?)')
      .run(copyId, configuration, runner, authority, JSON.stringify(publicOptions));
  }
  store.setManifest(copyId, applied);
}

export function cloneNode(store: Store, source: string, target: string, options: CloneOptions = {}): {id:string,nodes:NodeRecord[]} {
  const {db} = store;
  db.exec('SAVEPOINT clone_node');
  try {
    const root = store.get(source);
    if (!root || root.type === 'workspace' || root.type === 'client')
      throw Error('Clone source must be a TEAM, APP, PROFILE, USER or MEMBERSHIP');
    if (store.get(target)?.type !== 'team') throw Error('Clone target must be a TEAM');

    const branch = db.prepare(`
      WITH RECURSIVE branch(id, depth) AS (
        SELECT ?, 0
        UNION ALL
        SELECT n.id, b.depth + 1 FROM nodes n JOIN branch b ON n.parentId=b.id
        WHERE n.type != 'client'
      )
      SELECT id FROM branch ORDER BY depth, id
    `).all(source).map(row => store.get(String(row.id))!);
    const ids = new Map(branch.map(node => [node.id, randomUUID()]));
    const destinationAncestors = new Set<string>();
    for (let ancestor = store.get(target); ancestor; ancestor = ancestor.parentId ? store.get(ancestor.parentId) : undefined) {
      destinationAncestors.add(ancestor.id);
    }
    // Internal targets keep their structural relationship to each receiving TEAM.
    // External targets can become ancestors when the copied branch is mounted at the destination.
    if (branch.some(node => node.targetId && !ids.has(node.targetId) && destinationAncestors.has(node.targetId)))
      throw Error('A MEMBERSHIP cannot target its receiving TEAM or a structural ancestor');
    if (root.targetId && db.prepare('SELECT 1 FROM nodes WHERE parentId=? AND targetId=?').get(target, root.targetId))
      throw Error('Membership already exists');

    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    const hasSources = !!table.get('manifest_sources');
    const hasChoices = !!table.get('app_run_choices');
    const insert = db.prepare(`
      INSERT INTO nodes(id,parentId,type,name,status,email,permissions,manifest,profile,scope,targetId,icon)
      VALUES(?,?,?,?,?,?,?,NULL,?,?,?,?)
    `);
    for (const node of branch) {
      const id = ids.get(node.id)!;
      const permissions = structuredClone(node.permissions);
      rewritePermissions(permissions, ids);
      const parent = node.id === root.id ? target : ids.get(node.parentId!)!;
      insert.run(id, parent, node.type, node.name, node.type === 'team' ? 'working' : 'stopped',
        node.email, JSON.stringify(permissions), node.profile ? ids.get(node.profile) ?? node.profile : null,
        node.type === 'profile' ? JSON.stringify(remapSelector(node.scope ?? [], ids)) : null,
        node.targetId ? ids.get(node.targetId) ?? node.targetId : null,node.icon);
      if (node.type !== 'app') continue;
      copyApp(store, node, ids, options, hasSources, hasChoices);
    }
    const result = {id:ids.get(source)!, nodes:branch.map(node => store.get(ids.get(node.id)!)!)};
    db.exec('RELEASE clone_node');
    store.clearPermissionPaths();
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO clone_node; RELEASE clone_node');
    throw error;
  }
}
