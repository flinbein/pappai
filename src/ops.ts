// Built-in operations of a pappai connection.
import type { Op } from './connection.ts';
import { getNode, listNodes } from './db.ts';
import { PappaiError } from './protocol.ts';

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
  const {node: nodeId, method} = object(params);
  if (typeof nodeId !== 'string' || typeof method !== 'string') throw new PappaiError('pappai.invalid_input', 'call requires string node and method');
  const node = getNode(conn.ctx.db, nodeId);
  if (!node) throw new PappaiError('pappai.not_found', `No node ${nodeId}`);
  if (method === '$.node.get') {
    const {id, type, name, icon, description, parentId} = node;
    return {id, type, name, icon, description, parentId};
  }
  throw new PappaiError('pappai.not_found', 'Unknown method');
};

export const builtinOps = new Map<string, Op>([['me', me], ['discover', discover], ['call', call]]);
