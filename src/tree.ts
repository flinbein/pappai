// The node tree: nodes, permission rules and group members, changed in transactions.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { NodeRow, NodeType } from './db.ts';
import type { EnvSettings } from './env.ts';
import type { FilesSettings } from './files-format.ts';
import { normalizeIcon } from './icons.ts';
import { PappaiError } from './protocol.ts';

export type Rules = unknown[] | null;
export type TreeNode = NodeRow & {permissions: Rules; account: string | null; files: FilesSettings; env: EnvSettings; contract: Record<string, {type: string; readOnly?: boolean; [k: string]: unknown}>};
export type Snapshot = {
  nodes: Map<string, TreeNode>;
  children: Map<string, string[]>;
  members: Map<string, string[]>;
  groupsOf: Map<string, string[]>;
  leaseParents?: Map<string, string>;   // a lease for one call made through a lease → that lease
};
type Fields = {name?: string; icon?: string | null; description?: string | null};

const invalid = (message: string, path?: string) => new PappaiError('pappai.invalid_input', message, path ? {path} : undefined);
const conflict = () => new PappaiError('pappai.conflict', 'The value changed since it was read');
const notFound = (id: string) => new PappaiError('pappai.not_found', `No node ${id}`);

function checkName(name: unknown) {
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) throw invalid('Name must be 1-200 characters without control characters', '/name');
}
function checkDescription(description: unknown) {
  if (description !== null && (typeof description !== 'string' || description.length > 2000)) throw invalid('Description must be text of at most 2000 characters', '/description');
}

export class Tree {
  readonly db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }

  #tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  snapshot(): Snapshot {
    const nodes = new Map<string, TreeNode>();
    const children = new Map<string, string[]>();
    for (const r of this.db.prepare('SELECT id, parent_id, type, name, icon, description, version, permissions, account, files, env, contract FROM nodes ORDER BY created_at, rowid').all() as any[]) {
      nodes.set(r.id, {id: r.id, parentId: r.parent_id, type: r.type, name: r.name, icon: r.icon, description: r.description, version: r.version, permissions: JSON.parse(r.permissions), account: r.account, files: JSON.parse(r.files), env: JSON.parse(r.env), contract: JSON.parse(r.contract)});
      children.set(r.id, []);
    }
    for (const n of nodes.values()) if (n.parentId) children.get(n.parentId)?.push(n.id);
    const members = new Map<string, string[]>();
    const groupsOf = new Map<string, string[]>();
    for (const r of this.db.prepare('SELECT group_id, member_id FROM members ORDER BY rowid').all() as any[]) {
      (members.get(r.group_id) ?? members.set(r.group_id, []).get(r.group_id)!).push(r.member_id);
      (groupsOf.get(r.member_id) ?? groupsOf.set(r.member_id, []).get(r.member_id)!).push(r.group_id);
    }
    const leaseParents = new Map((this.db.prepare('SELECT node_id, parent_lease FROM leases WHERE parent_lease IS NOT NULL').all() as any[]).map(r => [r.node_id, r.parent_lease]));
    return {nodes, children, members, groupsOf, leaseParents};
  }

  get(id: string): NodeRow | undefined {
    const r = this.db.prepare('SELECT id, parent_id AS parentId, type, name, icon, description, version FROM nodes WHERE id = ?').get(id);
    return r ? {...r} as NodeRow : undefined;
  }

  #require(id: string): NodeRow {
    const n = this.get(id);
    if (!n) throw notFound(id);
    return n;
  }

  ancestors(id: string): string[] {
    const out: string[] = [];
    for (let p = this.#require(id).parentId; p; p = this.get(p)!.parentId) out.push(p);
    return out;
  }

  create(parentId: string, type: 'team' | 'user' | 'app' | 'lease', fields: Fields & {name: string; permissions?: Rules; account?: string; files?: FilesSettings; env?: EnvSettings}): NodeRow {
    const parent = this.#require(parentId);
    if (type === 'lease' ? parent.type !== 'app' && parent.type !== 'user' : parent.type !== 'workspace' && parent.type !== 'team')
      throw invalid(type === 'lease' ? 'A lease belongs to an app or a user' : 'Only the workspace and teams have children');
    checkName(fields.name);
    checkDescription(fields.description ?? null);
    const icon = normalizeIcon(fields.icon ?? null);
    const id = randomUUID();
    this.db.prepare('INSERT INTO nodes (id, parent_id, type, name, icon, description, permissions, account, files, env, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, parentId, type, fields.name, icon, fields.description ?? null, JSON.stringify(fields.permissions === undefined ? [] : fields.permissions),
        fields.account ?? null, JSON.stringify(fields.files ?? {open: []}), JSON.stringify(fields.env ?? {inherit: true, vars: {}}), Date.now());
    return this.get(id)!;
  }

  update(id: string, fields: Fields, baseVersion?: number): NodeRow {
    return this.#tx(() => {
      const n = this.#require(id);
      if (baseVersion !== undefined && baseVersion !== n.version) throw conflict();
      if ('name' in fields) checkName(fields.name);
      if ('description' in fields) checkDescription(fields.description);
      const icon = 'icon' in fields ? normalizeIcon(fields.icon ?? null) : n.icon;
      this.db.prepare('UPDATE nodes SET name = ?, icon = ?, description = ?, version = version + 1 WHERE id = ?')
        .run(fields.name ?? n.name, icon, 'description' in fields ? fields.description ?? null : n.description, id);
      return this.get(id)!;
    });
  }

  #subtree(snap: Snapshot, id: string): string[] {
    const out = [id];
    for (let i = 0; i < out.length; i++) out.push(...(snap.children.get(out[i]) ?? []));
    return out;
  }

  remove(id: string): string[] {
    if (id === '~') throw invalid('The workspace cannot be deleted');
    return this.#tx(() => {
      this.#require(id);
      const snap = this.snapshot();
      const ids = this.#subtree(snap, id);
      const gone = new Set(ids);
      const groups = new Set(ids.flatMap(x => snap.groupsOf.get(x) ?? []).filter(g => !gone.has(g)));
      const bump = this.db.prepare('UPDATE nodes SET members_version = members_version + 1 WHERE id = ?');
      for (const g of groups) bump.run(g);
      const del = this.db.prepare('DELETE FROM nodes WHERE id = ?');
      for (const x of [...ids].reverse()) del.run(x);
      return ids;
    });
  }

  // A group must not be a descendant of its member (membership in one's own descendant).
  #checkGroups(snap: Snapshot) {
    const isAncestor = (a: string, of: string) => {
      for (let p = snap.nodes.get(of)?.parentId; p; p = snap.nodes.get(p)?.parentId ?? null) if (p === a) return true;
      return false;
    };
    for (const [group, list] of snap.members) for (const m of list) {
      if (m === group || isAncestor(m, group)) throw invalid('A node cannot be a member of itself or of its descendant');
    }
  }

  move(id: string, parentId: string): void {
    if (id === '~') throw invalid('The workspace cannot be moved');
    this.#tx(() => {
      const n = this.#require(id);
      const parent = this.#require(parentId);
      if (n.type === 'lease') throw invalid('A lease cannot be moved');
      if (parent.type !== 'workspace' && parent.type !== 'team') throw invalid('Only the workspace and teams have children');
      if (parentId === id || this.ancestors(parentId).includes(id)) throw invalid('A node cannot move into its own subtree');
      this.db.prepare('UPDATE nodes SET parent_id = ?, version = version + 1 WHERE id = ?').run(parentId, id);
      this.#checkGroups(this.snapshot());
    });
  }

  clone(id: string, parentId: string, name?: string): NodeRow {
    if (id === '~') throw invalid('The workspace cannot be cloned');
    return this.#tx(() => {
      const snap = this.snapshot();
      if (!snap.nodes.has(id)) throw notFound(id);
      // A lease belongs to its lessor and holders; a copy would have neither (leases inside a cloned subtree are skipped).
      if (snap.nodes.get(id)!.type === 'lease') throw invalid('A lease cannot be cloned');
      const parent = this.#require(parentId);
      if (parent.type !== 'workspace' && parent.type !== 'team') throw invalid('Only the workspace and teams have children');
      if (name !== undefined) checkName(name);
      const mapping = new Map<string, string>();
      const insert = this.db.prepare('INSERT INTO nodes (id, parent_id, type, name, icon, description, permissions, account, files, env, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      // Limits and an APP's manifest come along (a cloned APP is stopped, never running); secrets stay with the source.
      const settings = this.db.prepare('SELECT limits, manifest, contract FROM nodes WHERE id = ?');
      const copySettings = this.db.prepare('UPDATE nodes SET limits = ?, manifest = ?, manifest_version = CASE WHEN ? IS NULL THEN 0 ELSE 1 END, contract = ? WHERE id = ?');
      const copy = (src: string, dest: string, rename?: string) => {
        const n = snap.nodes.get(src)!;
        if (n.type === 'lease') return;
        const nid = randomUUID();
        mapping.set(src, nid);
        insert.run(nid, dest, n.type, rename ?? n.name, n.icon, n.description, JSON.stringify(n.permissions), n.account, JSON.stringify(n.files), JSON.stringify(n.env), Date.now());
        const st = settings.get(src) as {limits: string; manifest: string | null; contract: string};
        copySettings.run(st.limits, st.manifest, st.manifest, st.contract, nid);
        for (const c of snap.children.get(src) ?? []) copy(c, nid);
      };
      copy(id, parentId, name);
      const addMember = this.db.prepare('INSERT INTO members (group_id, member_id) VALUES (?, ?)');
      for (const [src, nid] of mapping) for (const m of snap.members.get(src) ?? []) addMember.run(nid, m);
      this.#checkGroups(this.snapshot());
      return this.get(mapping.get(id)!)!;
    });
  }

  permissions(id: string): {permissions: Rules; version: number} {
    const r = this.db.prepare('SELECT permissions, permissions_version FROM nodes WHERE id = ?').get(id) as any;
    if (!r) throw notFound(id);
    return {permissions: JSON.parse(r.permissions), version: r.permissions_version};
  }

  setPermissions(id: string, permissions: Rules, baseVersion?: number): number {
    return this.#tx(() => {
      const {version} = this.permissions(id);
      if (baseVersion !== undefined && baseVersion !== version) throw conflict();
      this.db.prepare('UPDATE nodes SET permissions = ?, permissions_version = permissions_version + 1 WHERE id = ?').run(JSON.stringify(permissions), id);
      return version + 1;
    });
  }

  files(id: string): {files: FilesSettings; version: number} {
    const r = this.db.prepare('SELECT files, files_version FROM nodes WHERE id = ?').get(id) as any;
    if (!r) throw notFound(id);
    return {files: JSON.parse(r.files), version: r.files_version};
  }

  setFiles(id: string, files: FilesSettings, baseVersion?: number): number {
    return this.#tx(() => {
      const {version} = this.files(id);
      if (baseVersion !== undefined && baseVersion !== version) throw conflict();
      this.db.prepare('UPDATE nodes SET files = ?, files_version = files_version + 1 WHERE id = ?').run(JSON.stringify(files), id);
      return version + 1;
    });
  }

  app(id: string): {status: string; reason: string | null; manifest: unknown; version: number; contract: Record<string, unknown>} {
    const r = this.db.prepare('SELECT type, status, status_reason, manifest, manifest_version, contract FROM nodes WHERE id = ?').get(id) as any;
    if (!r) throw notFound(id);
    return {status: r.status ?? (r.manifest ? 'stopped' : 'unconfigured'), reason: r.status_reason, manifest: r.manifest ? JSON.parse(r.manifest) : null, version: r.manifest_version, contract: JSON.parse(r.contract)};
  }

  setManifest(id: string, manifest: unknown, contract: Record<string, unknown>, baseVersion?: number): number {
    return this.#tx(() => {
      const {version, status} = this.app(id);
      if (baseVersion !== undefined && baseVersion !== version) throw conflict();
      this.db.prepare(`UPDATE nodes SET manifest = ?, manifest_version = manifest_version + 1, contract = ?, status = ? WHERE id = ?`)
        .run(JSON.stringify(manifest), JSON.stringify(contract), status === 'unconfigured' ? 'stopped' : status, id);
      return version + 1;
    });
  }

  setContract(id: string, contract: Record<string, unknown>): void {
    this.db.prepare('UPDATE nodes SET contract = ? WHERE id = ?').run(JSON.stringify(contract), id);
  }

  setStatus(id: string, status: string, reason: string | null = null): void {
    this.db.prepare('UPDATE nodes SET status = ?, status_reason = ? WHERE id = ?').run(status, reason, id);
  }

  env(id: string): {env: EnvSettings; version: number} {
    const r = this.db.prepare('SELECT env, env_version FROM nodes WHERE id = ?').get(id) as any;
    if (!r) throw notFound(id);
    return {env: JSON.parse(r.env), version: r.env_version};
  }

  setEnv(id: string, env: EnvSettings, baseVersion?: number): number {
    return this.#tx(() => {
      const {version} = this.env(id);
      if (baseVersion !== undefined && baseVersion !== version) throw conflict();
      this.db.prepare('UPDATE nodes SET env = ?, env_version = env_version + 1 WHERE id = ?').run(JSON.stringify(env), id);
      return version + 1;
    });
  }

  limits(id: string): {limits: Record<string, unknown>; version: number} {
    const r = this.db.prepare('SELECT limits, limits_version FROM nodes WHERE id = ?').get(id) as any;
    if (!r) throw notFound(id);
    return {limits: JSON.parse(r.limits), version: r.limits_version};
  }

  setLimits(id: string, limits: Record<string, unknown>, baseVersion?: number): number {
    return this.#tx(() => {
      const {version} = this.limits(id);
      if (baseVersion !== undefined && baseVersion !== version) throw conflict();
      this.db.prepare('UPDATE nodes SET limits = ?, limits_version = limits_version + 1 WHERE id = ?').run(JSON.stringify(limits), id);
      return version + 1;
    });
  }

  members(id: string): {members: string[]; version: number} {
    const r = this.db.prepare('SELECT members_version FROM nodes WHERE id = ?').get(id) as any;
    if (!r) throw notFound(id);
    const members = (this.db.prepare('SELECT member_id FROM members WHERE group_id = ? ORDER BY rowid').all(id) as any[]).map(m => m.member_id);
    return {members, version: r.members_version};
  }

  setMembers(id: string, members: string[], baseVersion?: number): number {
    return this.#tx(() => {
      const group = this.#require(id);
      if (group.type !== 'team') throw invalid('Only teams have members');
      const {version} = this.members(id);
      if (baseVersion !== undefined && baseVersion !== version) throw conflict();
      const unique = [...new Set(members)];
      for (const m of unique) {
        const n = this.get(m);
        if (!n) throw notFound(m);
        if (n.type === 'workspace' || n.type === 'lease') throw invalid('Members are apps, users and teams', '/members');
      }
      this.db.prepare('DELETE FROM members WHERE group_id = ?').run(id);
      const add = this.db.prepare('INSERT INTO members (group_id, member_id) VALUES (?, ?)');
      for (const m of unique) add.run(id, m);
      this.#checkGroups(this.snapshot());
      this.db.prepare('UPDATE nodes SET members_version = members_version + 1 WHERE id = ?').run(id);
      return version + 1;
    });
  }
}
