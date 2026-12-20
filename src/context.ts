// Controller-wide state shared by connections.
import type { DatabaseSync } from 'node:sqlite';
import { EventBus } from './events.ts';
import { Tree } from './tree.ts';

export type Context = {db: DatabaseSync; tree: Tree; bus: EventBus};

export function createContext(db: DatabaseSync): Context {
  const tree = new Tree(db);
  return {db, tree, bus: new EventBus(tree)};
}
