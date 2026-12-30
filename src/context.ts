// Controller-wide state shared by connections.
import type { DatabaseSync } from 'node:sqlite';
import type { Cgroups } from './cgroups.ts';
import type { Config } from './config.ts';
import { EventBus } from './events.ts';
import { LeasesRuntime } from './leases.ts';
import { NodeTmp } from './node-tmp.ts';
import { StreamHub } from './streams.ts';
import { Tree } from './tree.ts';
import { UsersRuntime } from './users.ts';

export type Apps = {
  reconfigured(node: string): void; usesSecret?(node: string, key: string): boolean;
  start(node: string): {status: string}; stop(node: string): {status: string}; restart(node: string): {status: string}; status(node: string): {status: string; reason: string | null};
  acceptCallStream?(socket: import('node:stream').Duplex, listener: {nodeId: string}, header: {call?: unknown; channel?: unknown}): boolean;
  httpSocket?(node: string): Promise<string>; httpDirs?(node: string): {app: string; live: string};
  call(node: string, method: string, input: unknown, opts: {from: string; restrictedBy?: import('./access.ts').Restriction[]; version?: string; lease?: string | null; holder?: string | null; lent?: string | null; tag?: import('./connection.ts').Tag | null; signal?: AbortSignal; terminal?: import('./apps.ts').CallTerminal; stdio?: {stdin?: import('node:stream').Readable; stdout?: import('node:stream').Writable}}): Promise<unknown>;
};
export type Context = {db: DatabaseSync; tree: Tree; bus: EventBus; streams: StreamHub; cgroups?: Cgroups | null; config?: Config; streamTimeoutMs?: number; apps?: Apps; leases: LeasesRuntime; users: UsersRuntime; tmp: NodeTmp; downloads?: import('./transfers.ts').Downloads;
  mail?: (message: {to: string; subject: string; text: string}) => Promise<void>;
  adminSocket?: string; httpWaitMs?: number; webCheckMs?: number; webPingMs?: number; httpBodyIdleMs?: number; batchDetachMs?: number;
  webTerminals?: Map<string, import('./web-terminals.ts').WebTerminal>; keepTerminals?: Partial<import('./web-terminals.ts').KeepLimits>};

export function createContext(db: DatabaseSync, extra: {cgroups?: Cgroups | null; config?: Config; streamTimeoutMs?: number} = {}): Context {
  const tree = new Tree(db);
  const ctx = {db, tree, bus: new EventBus(tree), streams: new StreamHub(), ...extra} as Context;
  ctx.tmp = new NodeTmp(ctx);
  ctx.users = new UsersRuntime(ctx);
  ctx.leases = new LeasesRuntime(ctx);
  return ctx;
}
