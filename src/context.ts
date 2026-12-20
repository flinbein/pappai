// Controller-wide state shared by connections.
import type { DatabaseSync } from 'node:sqlite';
import type { Cgroups } from './cgroups.ts';
import type { Config } from './config.ts';
import { EventBus } from './events.ts';
import { StreamHub } from './streams.ts';
import { Tree } from './tree.ts';

export type Apps = {reconfigured(node: string): void; usesSecret?(node: string, key: string): boolean};
export type Context = {db: DatabaseSync; tree: Tree; bus: EventBus; streams: StreamHub; cgroups?: Cgroups | null; config?: Config; streamTimeoutMs?: number; apps?: Apps};

export function createContext(db: DatabaseSync, extra: {cgroups?: Cgroups | null; config?: Config; streamTimeoutMs?: number} = {}): Context {
  const tree = new Tree(db);
  return {db, tree, bus: new EventBus(tree), streams: new StreamHub(), ...extra};
}
