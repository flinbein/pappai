// Built-in operations of a pappai connection.
import type { Op } from './connection.ts';
import { getNode, listNodes } from './db.ts';
import { validateSubscriptions } from './events.ts';
import { PappaiError } from './protocol.ts';
import { callSystem } from './system.ts';

const object = (params: unknown): Record<string, unknown> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new PappaiError('pappai.invalid_input', 'Parameters must be an object');
  return params as Record<string, unknown>;
};

const me: Op = (_params, conn) => {
  const node = getNode(conn.ctx.db, conn.identity.nodeId);
  if (!node) throw new PappaiError('pappai.not_found', 'The connection identity no longer exists');
  return {id: node.id, type: node.type, name: node.name};
};

const discover: Op = (_params, conn) => ({
  nodes: listNodes(conn.ctx.db).map(({id, parentId, type, name, icon}) => ({id, parentId, type, name, icon})),
});

const call: Op = (params, conn) => {
  const {node, method, input} = object(params);
  if (typeof node !== 'string' || typeof method !== 'string') throw new PappaiError('pappai.invalid_input', 'call requires string node and method');
  if (method.startsWith('$.')) return callSystem(conn, node, method, input ?? {});
  throw new PappaiError('pappai.not_found', `Unknown method ${method} on ${node}`);
};

const subscriptions: Record<string, Op> = {
  'subscriptions.add': (params, conn) => { conn.ctx.bus.add(conn, validateSubscriptions(object(params).subscriptions)); return {}; },
  'subscriptions.set': (params, conn) => { conn.ctx.bus.set(conn, validateSubscriptions(object(params).subscriptions)); return {}; },
  'subscriptions.delete': (params, conn) => {
    const ids = object(params).ids;
    if (!Array.isArray(ids) || !ids.every(i => typeof i === 'string')) throw new PappaiError('pappai.invalid_input', 'ids must be an array of strings');
    conn.ctx.bus.remove(conn, ids);
    return {};
  },
  'subscriptions.get': (_params, conn) => ({subscriptions: conn.ctx.bus.get(conn)}),
};

export const builtinOps = new Map<string, Op>([['me', me], ['discover', discover], ['call', call], ...Object.entries(subscriptions)]);
