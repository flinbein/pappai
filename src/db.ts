// SQLite storage of the node tree.
import { DatabaseSync } from 'node:sqlite';

export type NodeType = 'workspace' | 'team' | 'user' | 'app' | 'lease';
export type NodeRow = {id: string; parentId: string | null; type: NodeType; name: string; icon: string | null; description: string | null; version: number};

const migrations: string[] = [
  `CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES nodes(id),
    type TEXT NOT NULL CHECK (type IN ('workspace', 'team', 'user', 'app', 'lease')),
    name TEXT NOT NULL,
    icon TEXT,
    description TEXT CHECK (description IS NULL OR length(description) <= 2000),
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX nodes_parent ON nodes(parent_id);
  INSERT INTO nodes (id, parent_id, type, name, created_at) VALUES ('~', NULL, 'workspace', 'Workspace', 0);`,
];

export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  const version = (db.prepare('PRAGMA user_version').get() as {user_version: number}).user_version;
  for (let v = version; v < migrations.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(migrations[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}

const columns = 'id, parent_id AS parentId, type, name, icon, description, version';

export function getNode(db: DatabaseSync, id: string): NodeRow | undefined {
  const row = db.prepare(`SELECT ${columns} FROM nodes WHERE id = ?`).get(id);
  return row ? {...row} as NodeRow : undefined;
}

export function listNodes(db: DatabaseSync): NodeRow[] {
  return db.prepare(`SELECT ${columns} FROM nodes ORDER BY created_at, rowid`).all().map(row => ({...row}) as NodeRow);
}
