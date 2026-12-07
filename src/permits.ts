import { lstatSync } from 'node:fs';
import { posix } from 'node:path';
import {compilePolicySchema,type ResolveNodes} from './policy-schema.ts';

export type NodeType = 'workspace' | 'team' | 'user' | 'app' | 'profile' | 'client' | 'membership';
export type NodeSelector = string | boolean;
export type SelectorGraph = {
  parent(id:string): string | null | undefined;
  children(id:string): string[];
  links(id:string): string[];
};
type NameSelector = string | boolean | (string | boolean)[];
type MessageSelector = NameSelector | Record<string, unknown>;
type PathSelector = string | string[] | boolean;
export type Rule = {
  node?: NodeSelector | NodeSelector[];
  nodeType?: NodeType | NodeType[];
  methods?: MessageSelector;
  events?: MessageSelector;
  discover?: boolean;
  checkPermissions?: boolean;
  network?: boolean;
  http?: boolean;
  membership?: boolean;
  read?: PathSelector;
  write?: PathSelector;
  deny?: boolean;
};
export type Permissions = Rule[] | null;

const nodeTypes = ['workspace', 'team', 'user', 'app', 'profile', 'client', 'membership'];
const knownFields = new Set(['node','nodeType','methods','events','discover','checkPermissions','network','http','membership','read','write','deny']);
const selectorSteps = new Set(['.', '..', '*', '**', '&']);
export const nodePathPattern = /^(?:[A-Za-z0-9_-]+|~|@|\.{1,2}|\*{1,2}|&)(?:\/(?:\.{1,2}|\*{1,2}|&))*$/;

function list<T>(value: T | T[]): T[] {
  return Array.isArray(value) ? value : [value];
}

export function validNodes(value: NodeSelector | NodeSelector[]): boolean {
  const selectors = list(value);
  return selectors.every((s, index) => {
    if (typeof s === 'boolean') return true;
    if (typeof s !== 'string') return false;
    if (s.startsWith('!')) return index < selectors.length - 1 && nodePathPattern.test(s.slice(1));
    return nodePathPattern.test(s);
  });
}

export function validNames(value: NameSelector): boolean {
  if (!Array.isArray(value)) return typeof value === 'boolean' || validNamePattern(value);
  return value.every(token => typeof token === 'boolean' ||
    (typeof token === 'string' && validNamePattern(token.startsWith('!') ? token.slice(1) : token)));
}

function validNamePattern(value: string): boolean {
  return typeof value === 'string' && value.split('.').every((part, i, parts) =>
    /^[\w$-]+$/.test(part) || part === '*' || (part === '**' && i === parts.length - 1));
}

export function validateSchemaSelector(node: any, types?: any) {
  if (!validNodes(node) || list(node).some(s => typeof s==='string' && /^!?@(?:\/|$)/.test(s))) throw Error('Invalid schema node selector');
  if (types !== undefined && !list(types).every(t => nodeTypes.includes(t))) throw Error('Invalid schema nodeType');
}

function validateMessages(filter: any) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
    if (!validNames(filter)) throw Error('Invalid message selector');
    return;
  }
  for (const [pattern,condition] of Object.entries(filter)) {
    if (!validNames(pattern)) throw Error('Invalid message name');
    for (const schema of list(condition)) {
      if (schema === '*' || typeof schema === 'boolean') continue;
      compilePolicySchema(schema,(selector,types) => {validateSchemaSelector(selector,types); return ['schema-validation'];});
    }
  }
}

function validPaths(value: PathSelector): boolean {
  return typeof value === 'boolean' || list(value).every(path => typeof path === 'string' &&
    posix.isAbsolute(path) && posix.normalize(path) === path && !path.includes('\0'));
}

function checkExistingComponents(path: string) {
  // These are container paths. Desktop development cannot resolve them on
  // the Windows host. On Linux, launch checks the complete mount again.
  if (process.platform !== 'linux') return;
  let component = '';
  for (const part of path.split('/').filter(Boolean)) {
    component += '/' + part;
    let entry;
    try { entry = lstatSync(component); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (entry.isSymbolicLink()) throw Error('Symbolic links are not allowed in filesystem permits: ' + component);
  }
}

export function validatePermissions(value: unknown, checkFilesystem = true): asserts value is Permissions {
  if (value === null) return;
  if (!Array.isArray(value)) throw new Error('Permissions must be an array or null');
  for (const rule of value) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) ||
        Object.keys(rule).some(k => !knownFields.has(k))) throw new Error('Unsupported permission rule');
    for (const field of ['discover','checkPermissions','network','http','membership','deny']) {
      if (field in rule && typeof rule[field] !== 'boolean') throw new Error('Invalid ' + field + ' permission');
    }
    if ('node' in rule && !validNodes(rule.node)) throw new Error('Unsupported node selector');
    if ('nodeType' in rule && !list(rule.nodeType).every(t => nodeTypes.includes(t))) {
      throw new Error('Invalid node type');
    }
    for (const field of ['methods','events']) {
      if (field in rule) validateMessages(rule[field]);
    }
    for (const field of ['read','write']) {
      if (field in rule && !validPaths(rule[field])) throw new Error('Invalid ' + field + ' path');
      for (const path of paths(rule[field])) {
        if (['/proc','/dev','/sys','/tmp','/run'].some(root => contains(root,path))) throw Error('Reserved system path');
        if (checkFilesystem) checkExistingComponents(path);
      }
    }
  }
}

function matchesNode(base: string, owners: string[], targets: string[], actorId: string, graph?: SelectorGraph): boolean {
  const steps=base.split('/');
  let anchor=owners[0];
  if (!selectorSteps.has(steps[0]!)) {
    const first=steps.shift();
    anchor=first==='@'?actorId:first!;
  } else {
    // Resolve leading structural ancestors directly, including relative legacy rules.
    let up=0;
    while (steps[0]==='.' || steps[0]==='..') if (steps.shift()==='..') up++;
    anchor=owners[up]!;
  }
  if (!anchor) return false;
  if (!steps.length) return anchor===targets[0];
  if (steps.length===1 && steps[0]==='*') return anchor===targets[1];
  if (steps.length===1 && steps[0]==='**') return targets.indexOf(anchor)>0;
  if (!graph) return false;

  // Match a single candidate by walking the inverse of each structural or link step.
  let current=new Set([targets[0]!]);
  for (const step of steps.reverse()) {
    if (step==='.') continue;
    const next=new Set<string>();
    for (const id of current) {
      if (step==='..') for (const child of graph.children(id)) next.add(child);
      if (step==='&') for (const link of graph.links(id)) next.add(link);
      if (step==='*' || step==='**') {
        let parent=graph.parent(id);
        while (parent) {
          next.add(parent);
          if (step==='*') break;
          parent=graph.parent(parent);
        }
      }
    }
    if (!next.size) return false;
    current=next;
  }
  return current.has(anchor);
}

export function selectsNode(rule: Pick<Rule,"node"|"nodeType">, owners: string[], targets: string[], type: NodeType, actorId: string, graph?: SelectorGraph): boolean {
  if (rule.nodeType !== undefined && !list(rule.nodeType).includes(type)) return false;
  for (const token of list(rule.node ?? true)) {
    if (token === true) return true;
    if (token === false) continue;
    const negative = token.startsWith('!');
    if (matchesNode(negative ? token.slice(1) : token, owners, targets, actorId, graph)) return !negative;
  }
  return false;
}

export function matchesName(filter: NameSelector | undefined, method: string): boolean {
  if (filter === undefined) return false;
  const parts = method.split('.');
  for (const token of list(filter)) {
    if (token === true) return true;
    if (token === false) continue;
    const exclude = token.startsWith('!');
    const mask = (exclude ? token.slice(1) : token).split('.');
    const recursive = mask.at(-1) === '**';
    if (recursive ? parts.length < mask.length : parts.length !== mask.length) continue;
    if (mask.every((part, i) => part === '*' || part === '**' || part === parts[i])) return !exclude;
  }
  return false;
}

export type Capability = 'methods'|'events'|'http'|'network'|'discover'|'checkPermissions'|'membership';
export type PermissionBound = 'possible'|'guaranteed';

export function allowsAtLevel(rules: Permissions, owners: string[], targets: string[], targetType: NodeType,
    actorId: string, method?: string, capability: Capability = method === undefined ? 'discover' : 'methods',
    data?: unknown, resolve?: ResolveNodes, graph?: SelectorGraph, bound?: PermissionBound): boolean {
  if (rules === null) return true;
  for (const rule of rules) {
    const mask = rule[capability];
    if (!mask || !selectsNode(rule,owners,targets,targetType,actorId,graph)) continue;
    if (method !== undefined) {
      if (typeof mask === 'object' && !Array.isArray(mask)) {
        const matched = Object.entries(mask).some(([name,condition]) => matchesName(name,method) &&
          list(condition).some(schema => {
            if (schema === '*' || schema === true) return true;
            if (schema === false) return false;
            // For an unknown predicate, take the branch that favors this bound.
            if (bound) return (bound === 'possible') !== !!rule.deny;
            try { return compilePolicySchema(schema,resolve)(data); } catch { return !!rule.deny; }
          }));
        if (!matched) continue;
      } else if (!matchesName(mask as NameSelector,method)) continue;
    }
    return !rule.deny;
  }
  return false;
}

function paths(value: PathSelector | undefined): string[] {
  if (value === true) return ['/'];
  if (!value) return [];
  return list(value).map(path => path === '/' ? path : path.replace(/\/$/, ''));
}

function contains(root: string, path: string): boolean {
  return root === '/' || path === root || path.startsWith(root + '/');
}

export const minimalPaths = ['/bin','/sbin','/lib','/usr','/etc'];
export function fileLevel(rules: Permissions, path: string): number {
  if (rules === null) return 2;
  let read: boolean | undefined, write: boolean | undefined;
  for (const rule of rules) {
    const r = paths(rule.read).some(root => contains(root,path));
    const w = paths(rule.write).some(root => contains(root,path));
    if (r || (w && !rule.deny)) read ??= !rule.deny;
    if (w || (r && rule.deny)) write ??= !rule.deny;
    if (read !== undefined && write !== undefined) break;
  }
  read ??= minimalPaths.some(root => contains(root,path));
  return read ? (write ? 2 : 1) : 0;
}

export function networkAllowed(chains:Permissions[][]) {
  return chains.some(chain=>chain.every(rules=>{
    if (rules === null) return true;
    const match=rules.find(rule=>rule.network);
    return !!match && !match.deny;
  }));
}

export function filesystemProfile(...subjects: Permissions[][][]) {
  if (subjects.every(chains => chains.some(chain => chain.every(r => r === null)))) return null;
  const anchors = new Set<string>(minimalPaths);
  for (const chain of subjects.flat()) for (const rules of chain) for (const rule of rules ?? []) {
    for (const path of [...paths(rule.read),...paths(rule.write)]) anchors.add(path);
  }
  const levels = new Map<string,number>();
  const read: string[] = [], write: string[] = [], hide: string[] = [];
  for (const path of [...anchors].sort((a,b) => a.length-b.length)) {
    const level = Math.min(...subjects.map(chains=>Math.max(...chains.map(chain =>
      Math.min(...chain.map(rules => fileLevel(rules,path)))))));
    let inherited = minimalPaths.includes(path) ? 1 : 0;
    for (const [parent,l] of levels) if (contains(parent,path)) inherited = l;
    // The runner always supplies the minimal mounts, even under a broader parent.
    if (minimalPaths.includes(path) && !levels.get('/')) inherited = 1;
    levels.set(path,level);
    if (level !== inherited) (level === 2 ? write : level === 1 ? read : hide).push(path);
  }
  return {read,write,network:subjects.every(networkAllowed),...(hide.length ? {hide} : {})};
}
export function sandboxFor(chain: Permissions[]) { return filesystemProfile([chain]); }

// A child can inherit only the mount modes its parent actually received. A
// read-only exception also stops a broader writable mount from granting writes.
export function mountedPermissions(sandbox: NonNullable<ReturnType<typeof filesystemProfile>>): Rule[] {
  const mounts = [
    ...sandbox.read.map(path => ({path, mode: 'read'})),
    ...sandbox.write.map(path => ({path, mode: 'write'})),
    ...(sandbox.hide ?? []).map(path => ({path, mode: 'hide'})),
  ].sort((a,b) => b.path.length-a.path.length);
  const rules: Rule[] = [];
  for (const {path,mode} of mounts) {
    if (mode === 'hide') rules.push({read:path,deny:true});
    else if (mode === 'write') rules.push({write:path});
    else rules.push({read:path}, {write:path,deny:true});
  }
  if (sandbox.network) rules.push({network:true});
  return rules;
}
