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
  `ALTER TABLE nodes ADD COLUMN permissions TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE nodes ADD COLUMN permissions_version INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE nodes ADD COLUMN members_version INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE nodes ADD COLUMN account TEXT;
  UPDATE nodes SET permissions = 'null' WHERE id = '~';
  CREATE TABLE members (
    group_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, member_id)
  );
  CREATE INDEX members_member ON members(member_id);`,
  `ALTER TABLE nodes ADD COLUMN files TEXT NOT NULL DEFAULT '{"open":[]}';
  ALTER TABLE nodes ADD COLUMN files_version INTEGER NOT NULL DEFAULT 1;
  UPDATE nodes SET files = '{"open":[],"keys":{"workspace":{"path":"/workspace","access":"RW"}}}' WHERE id = '~';`,
  `ALTER TABLE nodes ADD COLUMN limits TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE nodes ADD COLUMN limits_version INTEGER NOT NULL DEFAULT 1;`,
  `CREATE TABLE exclusions (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    dev TEXT NOT NULL,
    ino TEXT NOT NULL,
    PRIMARY KEY (node_id, path)
  );`,
  `ALTER TABLE nodes ADD COLUMN env TEXT NOT NULL DEFAULT '{"inherit":true,"vars":{}}';
  ALTER TABLE nodes ADD COLUMN env_version INTEGER NOT NULL DEFAULT 1;
  UPDATE nodes SET env = '{"vars":{"HOME":"/workspace"}}' WHERE id = '~';`,
  `ALTER TABLE nodes ADD COLUMN status TEXT;
  ALTER TABLE nodes ADD COLUMN status_reason TEXT;
  ALTER TABLE nodes ADD COLUMN manifest TEXT;
  ALTER TABLE nodes ADD COLUMN manifest_version INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE nodes ADD COLUMN contract TEXT NOT NULL DEFAULT '{}';`,
  `CREATE TABLE secrets (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, key)
  );`,
  `CREATE TABLE leases (
    node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    holders TEXT NOT NULL,
    exec TEXT NOT NULL DEFAULT 'null',
    delegate TEXT NOT NULL DEFAULT 'false',
    expires INTEGER,
    bind TEXT,
    created_by TEXT NOT NULL,
    client_host TEXT,
    suspended INTEGER NOT NULL DEFAULT 0,
    tmp INTEGER NOT NULL DEFAULT 0,
    ephemeral INTEGER NOT NULL DEFAULT 0
  );`,
  `CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    owner INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL,
    transports TEXT,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE sessions (
    hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    idle_until INTEGER NOT NULL,
    agent TEXT
  );
  CREATE TABLE elevations (
    hash TEXT PRIMARY KEY,
    session_hash TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
    idle_until INTEGER NOT NULL
  );
  CREATE TABLE email_codes (
    email TEXT NOT NULL,
    purpose TEXT NOT NULL,
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    expires INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (email, purpose)
  );
  CREATE TABLE code_requests (email TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, purpose TEXT NOT NULL, account_id TEXT, expires INTEGER NOT NULL);`,
  `ALTER TABLE leases ADD COLUMN setup INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE oauth_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE oauth_requests (id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE, redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL, state TEXT, expires INTEGER NOT NULL);
  CREATE TABLE oauth_codes (hash TEXT PRIMARY KEY, lease_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE oauth_tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, lease_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL, expires INTEGER NOT NULL);`,
  `ALTER TABLE nodes ADD COLUMN http TEXT;
  CREATE UNIQUE INDEX nodes_http_name ON nodes (json_extract(http, '$.name')) WHERE http IS NOT NULL;`,
  // An APP's public host is named by its ID; there is no name to store.
  `DROP INDEX nodes_http_name;
  ALTER TABLE nodes DROP COLUMN http;`,
  // OAuth refresh rotation: the tokens of one grant share grant_id; a rotated refresh token stays as used until it expires.
  `ALTER TABLE oauth_tokens ADD COLUMN grant_id TEXT;
  ALTER TABLE oauth_tokens ADD COLUMN used INTEGER NOT NULL DEFAULT 0;`,
  // The last sign-in of an account; failed code attempts per address over a rolling hour; the host /tmp of the
  // lessor's process that created a lease (a call's private /tmp).
  `ALTER TABLE accounts ADD COLUMN last_sign_in_at INTEGER;
  CREATE TABLE code_failures (email TEXT NOT NULL, purpose TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX code_failures_email ON code_failures(email, purpose);
  CREATE INDEX code_requests_email ON code_requests(email);
  ALTER TABLE leases ADD COLUMN tmp_dir TEXT;`,
  // Emailed one-time links replace sign-in codes: a link stores only the SHA-256 of its token; link_requests keeps the
  // hourly send limit per address.
  `DROP TABLE email_codes;
  DROP TABLE code_failures;
  DROP INDEX code_requests_email;
  ALTER TABLE code_requests RENAME TO link_requests;
  CREATE INDEX link_requests_email ON link_requests(email);
  CREATE TABLE email_links (
    hash TEXT PRIMARY KEY,
    purpose TEXT NOT NULL CHECK (purpose IN ('enroll', 'email')),
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    expires INTEGER NOT NULL
  );
  CREATE INDEX email_links_account ON email_links(account_id);`,
  // Quotas per client address (behind a trusted proxy) and per account.
  `ALTER TABLE challenges ADD COLUMN client TEXT;
  ALTER TABLE link_requests ADD COLUMN client TEXT;
  CREATE INDEX challenges_account ON challenges(account_id);
  CREATE INDEX challenges_client ON challenges(client);
  CREATE INDEX link_requests_client ON link_requests(client);`,
  // The lease through which a lease for one call was made: it bounds the lent files and ends with it.
  `ALTER TABLE leases ADD COLUMN parent_lease TEXT;`,
  // /tmp is on the disk and has no limit.
  `UPDATE nodes SET limits = json_remove(limits, '$.tmp');`,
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
