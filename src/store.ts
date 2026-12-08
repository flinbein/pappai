import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { allowsAtLevel, filesystemProfile, fileLevel, mountedPermissions, networkAllowed, selectsNode, validNodes, validateSchemaSelector, validatePermissions } from './permits.ts';
import type { Capability, NodeType, PermissionBound, Permissions, Rule, SelectorGraph } from './permits.ts';

export type NodeStatus = 'stopped' | 'working' | 'stopping' | 'error';
export type NodeRecord = {
  id: string;
  parentId: string | null;
  type: NodeType;
  name: string;
  status: NodeStatus;
  email: string | null;
  targetId?: string | null;
  permissions: Permissions;
  manifest: unknown;
  profile?: string | null;
  scope?: Rule['node'];
  httpName?: string | null;
  lastIssue: string | null;
};

type NodeSettings = {name?: string; email?: string; target?: string; permissions?: unknown; manifest?: unknown; profile?: unknown; scope?: unknown};
type SqlNode = Omit<NodeRecord,'permissions'|'manifest'|'scope'> & {permissions: string; manifest: string | null; scope?: string | null};
export type DirectoryEntry = Pick<NodeRecord,'id'|'parentId'|'type'|'name'> & {status?: NodeStatus;targetId?:string};
type PolicyNode = Pick<NodeRecord,'id'|'parentId'|'type'|'name'|'status'|'permissions'>;
type Graph = SelectorGraph & {
  get(id:string): NodeRecord | undefined;
  ids(): string[];
};
const membershipTargets: NodeType[] = ['app','user','profile','team'];
export type EventGraph = Pick<Store,'selects'|'eventRecipients'|'allowsEvent'>;
export function isProcessApp(node:NodeRecord) {
  return node.type==='app' && (node.manifest as {run?:{type?:string}} | null)?.run?.type==='process';
}
type PermissionLayer = {readonly clientId?:string;readonly subjects: readonly string[]; readonly permissions?: Rule[]};
export type PermissionContext = readonly PermissionLayer[];
const appFileCeiling: Rule[] = [{write:'/workspace',network:true}];

export function normalizeCreateTeamData(data: NodeSettings) {
  if (data.permissions !== undefined) return data;
  return {...data, permissions: [
    {node:'./**', methods:true, events:true, discover:true, network:true, http:true, checkPermissions:true},
    {node:'.', methods:'$.children.**'},
  ]};
}

export function normalizeCallData(method:string,data:any,targetType?:NodeType) {
  if (targetType==='profile' && !method.startsWith('$.') || targetType==='workspace' && method.startsWith('runners.'))
    return data ?? {};
  return method.startsWith('$.') && data===undefined ? {} : data;
}

function storedPermissions(value:string):Permissions {
  const permissions:Permissions=JSON.parse(value);
  for (const rule of permissions ?? []) Reflect.deleteProperty(rule,'delivery');
  return permissions;
}

function decode(row: SqlNode): NodeRecord {
  const {scope,...fields}=row;
  return {...fields,...(scope && {scope:JSON.parse(scope)}), permissions:storedPermissions(row.permissions), manifest: row.manifest ? JSON.parse(row.manifest) : null};
}

function emailKey(input: unknown) {
  if (typeof input !== 'string') throw new Error('Email required');
  const email = input.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error('Invalid email');
  return email;
}

function lineage<T extends PolicyNode>(node: T, get: (id: string) => T | undefined) {
  const result = [node];
  while (node.parentId !== null) {
    const parent = get(node.parentId);
    if (!parent) throw new Error('Incomplete workspace hierarchy');
    result.push(parent);
    node = parent;
  }
  return result;
}

function activeCaller<T extends PolicyNode>(node: T | undefined): node is T {
  return !!node && ['user','app','team','workspace'].includes(node.type) && node.status === 'working';
}

function subset(left:Set<string>,right:Set<string>) {
  return left.size<=right.size && [...left].every(id=>right.has(id));
}

export class Store {
  readonly db: DatabaseSync;
  profileTerminal:(method:string)=>boolean=()=>false;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec('CREATE TABLE IF NOT EXISTS user_env(user TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(user,key))');
    // SQLite requires foreign keys off while replacing a referenced table.
    db.exec('PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=5000;');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('CREATE TABLE IF NOT EXISTS store_migrations(version INTEGER PRIMARY KEY)');
      const version=Number(db.prepare('SELECT MAX(version) AS version FROM store_migrations').get()?.version ?? 0);
      if (![0,1,2,3,4].includes(version)) throw Error('Unsupported workspace database version');
      if (version < 3) {
        db.exec(`CREATE TABLE nodes_v2 (
          id TEXT PRIMARY KEY, parentId TEXT REFERENCES nodes(id), type TEXT NOT NULL,
          name TEXT NOT NULL, status TEXT NOT NULL, email TEXT UNIQUE, permissions TEXT NOT NULL,
          manifest TEXT, lastIssue TEXT, profile TEXT, scope TEXT,
          CHECK(type IN ('workspace','team','user','app','profile','client')),
          CHECK(status IN ('working','stopped','stopping','error')),
          CHECK((type='workspace') = (id='~')),
          CHECK((type='workspace') = (parentId IS NULL)),
          CHECK((type='user') = (email IS NOT NULL)),
          CHECK(type!='workspace' OR permissions='null')
        ) STRICT;`);
        if (version===2) db.exec('INSERT INTO nodes_v2 SELECT * FROM nodes; DROP TABLE nodes');
        if (version===1) {
          db.exec(`INSERT INTO nodes_v2(id,parentId,type,name,status,email,permissions,manifest,lastIssue)
            SELECT id,parentId,type,name,status,email,permissions,manifest,lastIssue FROM nodes;
            DROP TABLE nodes;`);
        }
        db.exec('ALTER TABLE nodes_v2 RENAME TO nodes; INSERT INTO store_migrations VALUES(3)');
      }
      if (version < 4) {
        db.exec(`CREATE TABLE nodes_v4 (
          id TEXT PRIMARY KEY, parentId TEXT REFERENCES nodes(id), type TEXT NOT NULL,
          name TEXT NOT NULL, status TEXT NOT NULL, email TEXT, permissions TEXT NOT NULL,
          manifest TEXT, lastIssue TEXT, profile TEXT, scope TEXT,
          targetId TEXT REFERENCES nodes(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
          CHECK(type IN ('workspace','team','user','app','profile','client','membership')),
          CHECK(status IN ('working','stopped','stopping','error')),
          CHECK((type='workspace') = (id='~')),
          CHECK((type='workspace') = (parentId IS NULL)),
          CHECK(type='user' OR email IS NULL),
          CHECK((type='membership') = (targetId IS NOT NULL)),
          CHECK(type!='workspace' OR permissions='null')
        ) STRICT;
        INSERT INTO nodes_v4(id,parentId,type,name,status,email,permissions,manifest,lastIssue,profile,scope)
          SELECT id,parentId,type,name,status,email,permissions,manifest,lastIssue,profile,scope FROM nodes;
        DROP TABLE IF EXISTS team_members;
        DROP TABLE nodes;
        ALTER TABLE nodes_v4 RENAME TO nodes;
        INSERT INTO store_migrations VALUES(4);`);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS personal_subscriptions(
          node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, rules TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS http_names(
          node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, name TEXT UNIQUE NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS profile_inheritance(
          profile TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
          runner TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY(profile,runner)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS nodes_parent ON nodes(parentId);
        CREATE INDEX IF NOT EXISTS nodes_email ON nodes(email) WHERE email IS NOT NULL;
        CREATE INDEX IF NOT EXISTS nodes_target ON nodes(targetId) WHERE targetId IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS unique_membership ON nodes(parentId,targetId) WHERE targetId IS NOT NULL;
        CREATE TABLE IF NOT EXISTS permission_graph_revision (
          id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
        ) STRICT;
        INSERT OR IGNORE INTO permission_graph_revision VALUES(1,0);
        CREATE TRIGGER IF NOT EXISTS permission_graph_insert AFTER INSERT ON nodes BEGIN
          UPDATE permission_graph_revision SET revision=revision+1 WHERE id=1;
        END;
        CREATE TRIGGER IF NOT EXISTS permission_graph_delete AFTER DELETE ON nodes BEGIN
          UPDATE permission_graph_revision SET revision=revision+1 WHERE id=1;
        END;
        CREATE TRIGGER IF NOT EXISTS permission_graph_update AFTER UPDATE OF parentId,type,status,permissions,targetId ON nodes
        WHEN OLD.parentId IS NOT NEW.parentId OR OLD.type IS NOT NEW.type OR OLD.status IS NOT NEW.status
          OR OLD.permissions IS NOT NEW.permissions OR OLD.targetId IS NOT NEW.targetId BEGIN
          UPDATE permission_graph_revision SET revision=revision+1 WHERE id=1;
        END;
        INSERT INTO nodes(id,type,name,status,permissions) VALUES('~','workspace','workspace','working','null')
          ON CONFLICT(id) DO NOTHING;
        INSERT OR IGNORE INTO store_migrations VALUES (1);
      `);
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='migrated_profile_methods'").get()) {
        db.exec('CREATE TABLE migrated_profile_methods(node TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, rules TEXT NOT NULL)');
        const save=db.prepare('INSERT INTO migrated_profile_methods VALUES(?,?)');
        const update=db.prepare('UPDATE nodes SET permissions=? WHERE id=?');
        for (const row of db.prepare("SELECT id,permissions FROM nodes WHERE permissions!='null'").all()) {
          const rules=JSON.parse(String(row.permissions)) as Array<Rule & {cli?:Rule['methods']}>;
          // Legacy method wildcards did not authorize PROFILE terminals. Preserve that boundary even for lists without a CLI rule.
          const terminal=rules.filter(rule=>rule.cli!==undefined).map(({node,nodeType,deny,cli})=>({node,nodeType,deny,methods:cli}));
          save.run(row.id,JSON.stringify(terminal));
          if (terminal.length) update.run(JSON.stringify(rules.map(({cli,...rule})=>rule)),row.id);
        }
      }
      db.exec(`CREATE TRIGGER IF NOT EXISTS replace_migrated_methods AFTER UPDATE OF permissions ON nodes BEGIN
        DELETE FROM migrated_profile_methods WHERE node=NEW.id;
      END`);
      if (version < 4 && db.prepare('PRAGMA foreign_key_check').get()) throw Error('Workspace foreign key violation');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally { db.exec('PRAGMA foreign_keys=ON'); }
  }

  get(id: string): NodeRecord | undefined {
    const row = this.db.prepare('SELECT n.*, h.name AS httpName FROM nodes n LEFT JOIN http_names h ON n.id=h.node WHERE n.id=?').get(id);
    return row ? decode(row as SqlNode) : undefined;
  }

  usersByEmail(email: string): NodeRecord[] {
    return this.db.prepare("SELECT * FROM nodes WHERE type='user' AND email=? ORDER BY id")
      .all(emailKey(email)).map(row=>decode(row as SqlNode));
  }

  byEmail(email: string): NodeRecord | undefined {
    const accounts=this.usersByEmail(email);
    if (accounts.length>1) throw Error('Email matches multiple users; use a user ID');
    return accounts[0];
  }

  create(parentId: string, type: Exclude<NodeType,'workspace'>, settings: NodeSettings): NodeRecord {
    if (!['team','user','app','profile','client','membership'].includes(type)) throw new Error('Unsupported node type');
    const parent = this.get(parentId);
    const parentTypes=type==='client'?['user']:type==='membership'?['team']:['workspace','team'];
    if (!parent || !parentTypes.includes(parent.type)) throw new Error('Invalid parent');
    const target=type==='membership'?this.get(settings.target ?? ''):undefined;
    if (type==='membership' && (!target || !membershipTargets.includes(target.type) || this.chain(parent).some(node=>node.id===target.id)))
      throw Error('Invalid membership target');
    if (type!=='membership' && settings.target!==undefined) throw Error('Only memberships have a target');
    if (target && this.db.prepare('SELECT 1 FROM nodes WHERE parentId=? AND targetId=?').get(parentId,target.id))
      throw Error('Membership already exists');
    const name=settings.name ?? target?.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 255) {
      throw new Error('Name required (up to 255 characters)');
    }
    const {permissions = type==='client' ? null : []} = type === 'team' ? normalizeCreateTeamData(settings) : settings;
    validatePermissions(permissions);
    const email = type === 'user' && settings.email !== undefined ? emailKey(settings.email) : null;
    if (type !== 'user' && settings.email !== undefined) throw new Error('Only users have an email');
    if (type === 'app') {
      if (!settings.manifest || typeof settings.manifest !== 'object' || Array.isArray(settings.manifest)) {
        throw new Error('APP needs an inline manifest');
      }
    } else if (settings.manifest !== undefined) throw new Error('Only APPs have manifests');
    const profile = settings.profile ?? null;
    if (profile !== null && (type !== 'app' || typeof profile !== 'string' || this.get(profile)?.type !== 'profile'))
      throw Error('Invalid APP profile');
    const scope = settings.scope === undefined ? [] : settings.scope;
    if ((type !== 'profile' && settings.scope !== undefined) || !Array.isArray(scope) || !validNodes(scope))
      throw Error('Invalid profile scope');
    const row = this.db.prepare(`
      INSERT INTO nodes(id,parentId,type,name,status,email,permissions,manifest,profile,scope,targetId)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING *
    `).get(randomUUID(), parentId, type, name, type === 'team' ? 'working' : 'stopped',
      email, JSON.stringify(permissions), type === 'app' ? JSON.stringify(settings.manifest) : null, profile, type==='profile' ? JSON.stringify(scope) : null,target?.id ?? null);
    this.clearPermissionPaths();
    return decode(row as SqlNode);
  }

  /** Used by the trusted local account-recovery command, in its credential-reset transaction. */
  ensureAdmin(input: string): NodeRecord {
    const email = emailKey(input);
    const existing=this.byEmail(email);
    const row=existing?this.db.prepare(`UPDATE nodes SET parentId='~',permissions='null',status='working',lastIssue=NULL WHERE id=? RETURNING *`)
      .get(existing.id):this.db.prepare(`INSERT INTO nodes(id,parentId,type,name,status,email,permissions)
        VALUES(?,'~','user',?,'working',?,'null') RETURNING *`).get(randomUUID(),email,email);
    this.clearPermissionPaths();
    return decode(row as SqlNode);
  }

  setStatus(id: string, status: NodeStatus, issue?: string): NodeRecord {
    const row = this.db.prepare(`
      UPDATE nodes SET status=?,lastIssue=COALESCE(?, lastIssue) WHERE id=? AND type IN ('user','app','profile','client','membership') RETURNING *
    `).get(status, issue ?? null, id);
    if (!row) throw new Error('No such lifecycle node');
    this.clearPermissionPaths();
    return decode(row as SqlNode);
  }

  setManifest(id: string, manifest: unknown) {
    const result = this.db.prepare("UPDATE nodes SET manifest=? WHERE id=? AND type='app'").run(JSON.stringify(manifest), id);
    if (!result.changes) throw Error('Unknown APP');
  }

  recoverInterruptedStops() {
    this.db.prepare("UPDATE nodes SET status='error', lastIssue=? WHERE type='app' AND status='stopping'")
      .run('Controller restarted before executor exit was confirmed');
  }

  eventRecipients(): NodeRecord[] {
    return this.db.prepare("SELECT * FROM nodes WHERE type IN ('app','user') ORDER BY rowid").all().map(row=>decode(row as SqlNode));
  }

  permissionSubjects(ownerId?: string): string[] {
    if (ownerId===undefined) return this.db.prepare("SELECT id FROM nodes WHERE type!='workspace'").all().map(row=>String(row.id));
    const rows=this.db.prepare(`
      WITH RECURSIVE affected(id) AS (
        SELECT id FROM nodes WHERE id=?
        UNION SELECT child.id FROM nodes child JOIN affected ON child.parentId=affected.id
        UNION SELECT link.targetId FROM nodes link JOIN affected ON link.id=affected.id
          WHERE link.type='membership' AND link.status='working'
      )
      SELECT id FROM affected WHERE id!='~'
    `).all(ownerId);
    return rows.map(row=>String(row.id));
  }

  workingApps(): NodeRecord[] {
    return this.db.prepare("SELECT * FROM nodes WHERE type='app' AND status='working'").all().map(row => decode(row as SqlNode));
  }

  private liveGraph:Graph = {
    get:id=>this.get(id),
    ids:()=>this.db.prepare('SELECT id FROM nodes ORDER BY id').all().map(row=>String(row.id)),
    parent:id=>this.get(id)?.parentId,
    children:id=>this.db.prepare('SELECT id FROM nodes WHERE parentId=? ORDER BY id').all(id).map(row=>String(row.id)),
    links:id=>this.db.prepare('SELECT id FROM nodes WHERE targetId=? ORDER BY id').all(id).map(row=>String(row.id)),
  };

  private permissionPaths=new Map<string,NodeRecord[][]>();
  private permissionPathVersion:unknown;

  clearPermissionPaths() {
    this.permissionPaths.clear();
  }

  private chain(node:NodeRecord,graph=this.liveGraph) {
    return lineage(node,graph.get);
  }

  private membershipAllowed(target:NodeRecord,link:NodeRecord,graph:Graph) {
    if (link.type!=='membership' || link.status!=='working' || link.targetId!==target.id) return false;
    const ancestry=this.chain(link,graph).map(node=>node.id);
    const owners=this.chain(target,graph);
    return owners.every((owner,index)=>allowsAtLevel(owner.permissions,owners.slice(index).map(node=>node.id),
      ancestry,'membership',target.id,undefined,'membership',undefined,undefined,graph));
  }

  activeMemberships(target:NodeRecord,graph=this.liveGraph) {
    return graph.links(target.id).map(id=>graph.get(id)!).filter(link=>this.membershipAllowed(target,link,graph));
  }

  membershipSnapshot() {
    const pairs=new Map<string,string>();
    for (const row of this.db.prepare("SELECT * FROM nodes WHERE type='membership' AND status='working' ORDER BY id").all()) {
      const link=decode(row as SqlNode), target=this.get(link.targetId!);
      if (target && this.membershipAllowed(target,link,this.liveGraph)) pairs.set(link.id,target.id);
    }
    return pairs;
  }

  private paths(actor:NodeRecord,graph=this.liveGraph):NodeRecord[][] {
    const cacheable=graph===this.liveGraph && !this.db.isTransaction;
    if (cacheable) {
      // The persisted revision also covers changes by other Store instances.
      const version=this.db.prepare('SELECT revision FROM permission_graph_revision WHERE id=1').get()?.revision;
      if (version!==this.permissionPathVersion) {
        this.clearPermissionPaths();
        this.permissionPathVersion=version;
      }
      const saved=this.permissionPaths.get(actor.id);
      if (saved) return saved;
    }
    const queue=[{path:this.chain(actor,graph),used:new Set<string>()}];
    const result:Array<{path:NodeRecord[];ids:Set<string>}>=[];
    const links=new Map<string,NodeRecord[]>();
    const explored=new Map<string,Set<string>[]>();
    while (queue.length) {
      const {path,used}=queue.pop()!;
      const key=path.map(node=>node.id).join('/');
      const earlier=explored.get(key) ?? [];
      if (earlier.some(prior=>subset(prior,used))) continue;
      explored.set(key,[...earlier.filter(prior=>!subset(used,prior)),used]);
      const checked=path.filter(node=>node.permissions!==null);
      const ids=new Set(checked.map(node=>node.id));
      if (!result.some(entry=>subset(entry.ids,ids))) {
        for (let i=result.length-1;i>=0;i--)
          if (subset(ids,result[i]!.ids)) result.splice(i,1);
        result.push({path:checked,ids});
      }
      for (const [index,target] of path.entries()) {
        let admitted=links.get(target.id);
        if (!admitted) {
          admitted=this.activeMemberships(target,graph);
          links.set(target.id,admitted);
        }
        for (const link of admitted) if (!used.has(link.id)) {
          queue.push({path:[...path.slice(0,index),...this.chain(link,graph)],used:new Set([...used,link.id])});
        }
      }
    }
    const paths=result.map(entry=>entry.path);
    if (cacheable) this.permissionPaths.set(actor.id,paths);
    return paths;
  }

  private selected(graph:Graph,ownerId:string,targetId:string,selector:NonNullable<Rule['node']>,types?:Rule['nodeType'],caller=ownerId) {
    const owner=graph.get(ownerId), target=graph.get(targetId);
    if (!owner || !target || !validNodes(selector)) return false;
    return selectsNode({node:selector,nodeType:types},this.chain(owner,graph).map(n=>n.id),
      this.chain(target,graph).map(n=>n.id),target.type,caller,graph);
  }

  selects(ownerId:string,targetId:string,selector:Rule['node']=true,types?:Rule['nodeType'],caller=ownerId) {
    return this.selected(this.liveGraph,ownerId,targetId,selector,types,caller);
  }

  resolveNodes(owner:string,selector:Rule['node'],types?:Rule['nodeType'],graph=this.liveGraph) {
    validateSchemaSelector(selector,types);
    return graph.ids().filter(id=>this.selected(graph,owner,id,selector ?? true,types));
  }

  eventSnapshot():EventGraph {
    const rows=this.db.prepare("SELECT id,parentId,type,name,status,permissions,profile,scope,targetId,json_extract(manifest,'$.run.type') AS runner FROM nodes ORDER BY rowid").all();
    const nodes=new Map(rows.map(row=>{
      const node=decode({...row,email:null,lastIssue:null,manifest:JSON.stringify({run:{type:row.runner}})} as SqlNode);
      return [node.id,node];
    }));
    const children=new Map<string,string[]>(), links=new Map<string,string[]>();
    for (const node of nodes.values()) {
      if (node.parentId) children.set(node.parentId,[...(children.get(node.parentId) ?? []),node.id]);
      if (node.targetId) links.set(node.targetId,[...(links.get(node.targetId) ?? []),node.id]);
    }
    const ids=[...nodes.keys()].sort();
    const recipients=[...nodes.values()].filter(node=>node.type==='app'||node.type==='user');
    const graph:Graph={get:id=>nodes.get(id),ids:()=>ids,parent:id=>nodes.get(id)?.parentId,
      children:id=>children.get(id) ?? [],links:id=>links.get(id) ?? []};
    return {
      selects:(owner,id,selector=true,types,caller=owner)=>this.selected(graph,owner,id,selector,types,caller),
      eventRecipients:()=>recipients,
      allowsEvent:(receiver,source,event,data)=>this.permitted(receiver,source,'events',event,data,false,false,undefined,graph),
    };
  }

  profileFor(app:NodeRecord,graph=this.liveGraph) {
    if (!app.profile) return undefined;
    const profile=graph.get(app.profile);
    if (profile?.type === 'profile' && profile.status === 'working' &&
        this.selected(graph,profile.id,app.id,profile.scope ?? [],'app')) {
      const runner = (app.manifest as {run?:{type?:string}} | null)?.run?.type;
      if (runner && !isProcessApp(app)) this.profileChain(profile.id,runner,graph);
      return profile;
    }
    if (isProcessApp(app)) return undefined;
    throw Error('Profile does not permit this APP');
  }

  profileChain(profileId:string, runner:string, graph=this.liveGraph) {
    const sources = this.db.prepare('SELECT source FROM profile_inheritance WHERE profile=? AND runner=?');
    const chain = new Set<string>();
    let consumer: string | undefined;
    let id: string | undefined = profileId;
    while (id !== undefined) {
      if (chain.has(id)) throw Error('Profile inheritance cycle');
      const profile = graph.get(id);
      if (profile?.type !== 'profile' || profile.status !== 'working' ||
          (consumer !== undefined && !this.selected(graph,id,consumer,profile.scope ?? [],'profile'))) {
        throw Error('Inherited profile is unavailable');
      }
      chain.add(id);
      consumer = id;
      id = sources.get(id,runner)?.source as string | undefined;
    }
    return [...chain];
  }

  setProfileInheritance(profileId:string, runner:string, sourceId:string) {
    if (this.get(profileId)?.type !== 'profile') throw Error('Profile unavailable');
    if (profileId === sourceId) throw Error('Profile inheritance cycle');
    const chain = this.profileChain(sourceId,runner);
    if (chain.includes(profileId)) throw Error('Profile inheritance cycle');
    const source = this.get(sourceId)!;
    if (!this.selected(this.liveGraph,sourceId,profileId,source.scope ?? [],'profile'))
      throw Error('Inherited profile is unavailable');
    this.db.prepare(`INSERT INTO profile_inheritance(profile,runner,source) VALUES(?,?,?)
      ON CONFLICT(profile,runner) DO UPDATE SET source=excluded.source`).run(profileId,runner,sourceId);
  }

  isAdmin(actorId: string): boolean {
    const actor = this.get(actorId);
    if (!activeCaller(actor)) return false;
    return this.principalAdmin(actor);
  }

  private principalAdmin(actor: NodeRecord) {
    try {
      this.profileFor(actor);
      return this.chain(actor).every(n=>n.permissions===null);
    } catch { return false; }
  }

  private filePolicies(node: NodeRecord, actor = node) {
    const ids = this.chain(actor).map(n=>n.id);
    return this.paths(node).map(chain=>chain.map(owner=>owner.permissions?.filter(rule=>
      selectsNode(rule,this.chain(owner).map(n=>n.id),ids,actor.type,actor.id,this.liveGraph)) ?? null));
  }

  profileMcpNetwork(app:NodeRecord, appNetwork:boolean) {
    const profile=this.profileFor(app);
    return !!profile && appNetwork && networkAllowed(this.filePolicies(profile,app));
  }

  profileMcpPolicy(profileId:string,actorId:string,context?:PermissionContext,ceiling?:ReturnType<typeof filesystemProfile>,admin=false) {
    this.validateContext(actorId,context);
    const profile=this.get(profileId), actor=this.get(actorId);
    if (profile?.type!=='profile' || !actor) throw Error('Profile MCP policy unavailable');
    const rules=this.filePolicies(profile,actor);
    const sandbox=admin
      ? filesystemProfile(rules) ?? filesystemProfile([[appFileCeiling]])!
      : this.subjectFileSnapshot(actorId,actorId,context,ceiling,true,rules).sandbox!;
    return {...sandbox,network:sandbox.network && networkAllowed(rules)};
  }

  private principalFilePolicies(id:string) {
    const node=this.get(id);
    if (!node || node.type === 'profile') throw Error('Unknown filesystem principal');
    this.profileFor(node);
    const policies=this.filePolicies(node);
    if (node.type!=='app' && (!policies.some(chain=>chain.length===0) || this.principalAdmin(node))) return policies;
    // An unrestricted delegated path can use the workspace without mounting
    // controller-private files or turning off isolation. APPs have the same ceiling.
    return policies.map(chain=>[...chain,appFileCeiling]);
  }
  sandbox(nodeId: string) {
    return filesystemProfile(this.principalFilePolicies(nodeId));
  }

  allowsFile(actorId: string, path: string, write = false) {
    return this.fileSnapshot(actorId).allows(path,write);
  }

  fileSnapshot(actorId:string, ctx?:PermissionContext, ceiling?:ReturnType<typeof filesystemProfile>, forceAppSandbox=false) {
    this.validateContext(actorId,ctx);
    return this.subjectFileSnapshot(actorId,actorId,ctx,ceiling,forceAppSandbox);
  }

  private subjectFileSnapshot(actorId:string, subjectId:string, ctx?:PermissionContext, ceiling?:ReturnType<typeof filesystemProfile>,
    forceAppSandbox=false, profileRules?:Permissions[][]) {
    const subjects=[this.principalFilePolicies(subjectId)];
    if (profileRules) subjects.push(profileRules);
    const actor=this.get(actorId)!;
    const actorIds=this.chain(actor).map(n=>n.id);
    for (const layer of ctx ?? []) {
      for (const id of layer.subjects) subjects.push(this.principalFilePolicies(id));
      const owner=layer.clientId ? this.activeClient(layer.clientId) : actor;
      const rules=layer.clientId ? owner.permissions : layer.permissions;
      if (rules) {
        const ids=this.chain(owner).map(n=>n.id);
        subjects.push([[rules.filter(rule=>selectsNode(rule,ids,actorIds,actor.type,actorId,this.liveGraph))]]);
      }
    }
    if (ceiling) subjects.push([[mountedPermissions(ceiling)]]);
    let sandbox=filesystemProfile(...subjects);
    if (forceAppSandbox && !sandbox) {
      subjects.push([[appFileCeiling]]);
      sandbox=filesystemProfile(...subjects);
    }
    const allows=(path:string,write=false) => {
      if (typeof path !== 'string' || !path.startsWith('/') || path.includes('//') || path.includes('\0') || path.split('/').some(p=>p==='.' || p==='..')) return false;
      if (path==='/tmp' || path.startsWith('/tmp/')) return true;
      if (!sandbox) return true;
      if (['/proc','/dev','/sys','/run'].some(p=>path===p || path.startsWith(p+'/'))) return false;
      return subjects.every(policies=>policies.some(chain=>chain.every(rules=>fileLevel(rules,path)>=(write?2:1))));
    };
    return {sandbox,allows};
  }

  private permitted(actorId: string,targetId: string,capability: Capability,method?:string,data?:unknown,recovery = false, live = false,
    bound?:PermissionBound,graph=this.liveGraph) {
    const actor=graph.get(actorId),target=graph.get(targetId);
    if (!actor || (!(live && actor.type==='app') && !(recovery && actor.type==='user' && actorId===targetId) && !activeCaller(actor)) || !target) return false;
    const targets = this.chain(target,graph).map(n=>n.id);
    try {
      this.profileFor(actor,graph);
      const profileMethod=target.type==='profile' && capability==='methods' && method && this.profileTerminal(method);
      return this.paths(actor,graph).some(chain=>chain.every(owner=>{
        const snapshot=profileMethod && this.db.prepare('SELECT rules FROM migrated_profile_methods WHERE node=?').get(owner.id);
        const rules=snapshot ? JSON.parse(String(snapshot.rules)) : owner.permissions;
        return allowsAtLevel(rules,this.chain(owner,graph).map(n=>n.id),targets,target.type,actorId,method,capability,data,
          (selector,types)=>this.resolveNodes(owner.id,selector,types,graph),graph,bound);
      }));
    } catch { return false; }
  }
  allowsLiveExecutor(actor:string,target:string,method:string,data?:unknown) {
    return this.permitted(actor,target,'methods',method,data,false,true);
  }

  allowsRecovery(actor:string,target:string,method:string) { return this.permitted(actor,target,'methods',method,{},true); }

  allows(actor: string,target: string,method: string,data?:unknown) {
    return typeof method === 'string' && !!method && this.permitted(actor,target,'methods',method,data);
  }
  allowsEvent(receiver:string,source:string,event:string,data?:unknown) {
    return this.permitted(receiver,source,'events',event,data);
  }
  hasHttp(id:string) { return this.permitted(id,id,'http'); }
  canDiscover(actor:string,target:string) { return this.permitted(actor,target,'discover'); }

  private restrictionSubject(id:string) {
    const node=this.get(id);
    if (!activeCaller(node) || node.type==='workspace') throw Error('Permission denied');
    try { this.profileFor(node); } catch { throw Error('Permission denied'); }
    return node;
  }

  private activeClient(id:string) {
    const client=this.get(id);
    if (client?.type!=='client' || client.status!=='working' || this.get(client.parentId!)?.status!=='working')
      throw Error('Inactive client');
    return client;
  }

  private layerAllows(actor:string, layer:PermissionLayer, target:string, capability:Capability, method?:string, data?:unknown,
    bound?:PermissionBound) {
    if (!layer.subjects.every(id=>this.principalAllows(id,target,capability,method,data,bound))) return false;
    const owner=layer.clientId ? this.activeClient(layer.clientId) : this.get(actor);
    const rules=layer.clientId ? owner!.permissions : layer.permissions;
    if (!rules) return true;
    const node=this.get(target);
    return !!owner && !!node && allowsAtLevel(rules,this.chain(owner).map(n=>n.id),
      this.chain(node).map(n=>n.id),node.type,actor,method,capability,data,
      (selector,types)=>this.resolveNodes(owner.id,selector,types),this.liveGraph,bound);
  }

  private principalAllows(id:string,target:string,capability:Capability,method?:string,data?:unknown,bound?:PermissionBound) {
    if (id===target && capability==='checkPermissions') return activeCaller(this.get(id));
    return this.permitted(id,target,capability,method,data,false,false,bound);
  }

  private authorizeSubject(actor:string, inherited:PermissionContext, id:string) {
    if (id!==actor && (!this.principalAllows(actor,id,'checkPermissions') ||
        !inherited.every(layer=>this.layerAllows(actor,layer,id,'checkPermissions')))) throw Error('Permission denied');
    this.restrictionSubject(id);
  }

  validateContext(actor:string, ctx:PermissionContext|undefined) {
    if (!ctx) return;
    const caller=this.get(actor);
    if (!activeCaller(caller)) throw Error('Permission denied');
    try { this.profileFor(caller); } catch { throw Error('Permission denied'); }
    // Grants within a single request are acquired together. Later requests must
    // also pass every earlier bound, including after membership or rule changes.
    const inherited:PermissionLayer[]=[];
    for (const layer of ctx) {
      if (layer.clientId) this.activeClient(layer.clientId);
      for (const id of layer.subjects) this.authorizeSubject(actor,inherited,id);
      inherited.push(layer);
    }
  }

  restrict(actor:string, inherited:PermissionContext|undefined, restrictPermissions?:unknown, permissions?:unknown):PermissionContext|undefined {
    if (restrictPermissions!==undefined && (!Array.isArray(restrictPermissions) ||
        !restrictPermissions.every(id=>typeof id==='string'))) throw Error('Expected restrictPermissions to be an array of node IDs');
    const subjects=[...new Set((restrictPermissions ?? []) as string[])];
    if (!subjects.length && permissions==null) {
      this.validateContext(actor,inherited);
      return inherited;
    }
    const layer: {subjects:string[];permissions?:Rule[]}={subjects};
    const ctx=[...(inherited ?? []),layer];
    this.validateContext(actor,ctx);
    if (permissions!=null) {
      // Transient rules only narrow access. Checking the controller filesystem
      // here would allow an ordinary caller to probe paths outside their view.
      validatePermissions(permissions,false);
      layer.permissions=structuredClone(permissions);
    }
    return ctx;
  }

  private subjectsAdmin(subject:string,ctx?:PermissionContext) {
    const principal=this.get(subject);
    return activeCaller(principal) && this.principalAdmin(principal) &&
      (ctx ?? []).every(layer=>(!layer.clientId || this.activeClient(layer.clientId).permissions===null) && !layer.permissions && layer.subjects.every(id=>this.principalAdmin(this.get(id)!)));
  }

  contextAdmin(actor:string,ctx?:PermissionContext) {
    this.validateContext(actor,ctx);
    return this.subjectsAdmin(actor,ctx);
  }

  private subjectAllows(actor:string,subject:string,ctx:PermissionContext|undefined,target:string,capability:Capability,method?:string,
    data?:unknown,bound?:PermissionBound) {
    if (capability==='methods' && target==='~' && (method?.startsWith('$.runners.') || method?.startsWith('runners.')) &&
        !this.subjectsAdmin(subject,ctx)) return false;
    return this.principalAllows(subject,target,capability,method,data,bound) &&
      (ctx ?? []).every(layer=>this.layerAllows(actor,layer,target,capability,method,data,bound));
  }

  contextAllows(actor:string,ctx:PermissionContext|undefined,target:string,capability:Capability,method?:string,data?:unknown) {
    this.validateContext(actor,ctx);
    return this.subjectAllows(actor,actor,ctx,target,capability,method,data);
  }

  checkPermissions(actor:string,params:any,ctx?:PermissionContext,ceiling?:ReturnType<typeof filesystemProfile>) {
    this.validateContext(actor,ctx);
    const caller=this.get(actor);
    if (!activeCaller(caller)) throw Error('Permission denied');
    try { this.profileFor(caller); } catch { throw Error('Permission denied'); }
    const subject=params?.subject===undefined ? actor : params.subject;
    if (typeof subject!=='string') throw Error('Permission denied');
    if (subject!==actor) this.authorizeSubject(actor,ctx ?? [],subject);
    const action=params?.action;
    if (!action || typeof action!=='object' || Array.isArray(action)) throw Error('Expected a permission action');
    const {type,node}=action;
    const mode=params.mode;
    if (mode!==undefined && mode!=='exact' && mode!=='withoutData') throw Error('Unknown permission check mode');
    if (mode==='withoutData') {
      if (type!=='call' && type!=='event') throw Error('Expected a call or event action for withoutData');
      if (action.data!==undefined) throw Error('Omit action data for withoutData');
    }
    if (['network','read','write'].includes(type)) {
      const view=this.subjectFileSnapshot(actor,subject,ctx,actor===subject ? ceiling : undefined);
      if (type==='network') return {allowed:view.sandbox?.network ?? true};
      if (typeof action.path!=='string' || !action.path.startsWith('/')) throw Error('Expected an absolute path');
      return {allowed:view.allows(action.path,type==='write')};
    }
    if (type==='http') return {allowed:this.subjectAllows(actor,subject,ctx,subject,'http')};
    if (typeof node!=='string' || !node) throw Error('Expected an action node');
    switch (type) {
      case 'call': {
        if (typeof action.method!=='string' || !action.method) throw Error('Expected an action method');
        if (mode==='withoutData') return this.checkWithoutData(actor,subject,ctx,node,'methods',action.method);
        const data=normalizeCallData(action.method,action.data,this.get(node)?.type);
        return {allowed:this.subjectAllows(actor,subject,ctx,node,'methods',action.method,data)};
      }
      case 'event':
        if (typeof action.event!=='string' || !action.event) throw Error('Expected an event name');
        if (mode==='withoutData') return this.checkWithoutData(actor,subject,ctx,node,'events',action.event);
        return {allowed:this.subjectAllows(actor,subject,ctx,node,'events',action.event,action.data)};
      case 'help': case 'discover': return {allowed:this.subjectAllows(actor,subject,ctx,node,'discover')};
      case 'checkPermissions': {
        if (node===subject) return {allowed:true};
        if (!this.subjectAllows(actor,subject,ctx,node,'checkPermissions')) return {allowed:false};
        try { this.restrictionSubject(node); } catch { return {allowed:false}; }
        return {allowed:true};
      }
      default: throw Error('Unknown permission action');
    }
  }

  private checkWithoutData(actor:string,subject:string,ctx:PermissionContext|undefined,target:string,capability:'methods'|'events',
    name:string):{decision:'allowed'|'denied'|'dependsOnData'} {
    if (!this.subjectAllows(actor,subject,ctx,target,capability,name,undefined,'possible')) return {decision:'denied'};
    if (this.subjectAllows(actor,subject,ctx,target,capability,name,undefined,'guaranteed')) return {decision:'allowed'};
    return {decision:'dependsOnData'};
  }

  getSubscriptions(id:string): any[] {
    const row=this.db.prepare('SELECT rules FROM personal_subscriptions WHERE node=?').get(id);
    return row ? JSON.parse(String(row.rules)) : [];
  }
  setSubscriptions(id:string,rules:any[]) {
    this.db.prepare('INSERT OR REPLACE INTO personal_subscriptions(node,rules) VALUES(?,?)').run(id,JSON.stringify(rules));
  }
  getByHttpName(name:string) {
    const row=this.db.prepare('SELECT node FROM http_names WHERE name=?').get(name);
    return row ? this.get(String(row.node)) : undefined;
  }
  setHttpName(id:string,name:unknown) {
    if (this.get(id)?.type!=='app') throw Error('Expected an APP');
    if (name===null) { this.db.prepare('DELETE FROM http_names WHERE node=?').run(id); return; }
    if (typeof name!=='string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw Error('Invalid HTTP name');
    this.db.prepare('INSERT INTO http_names VALUES(?,?) ON CONFLICT(node) DO UPDATE SET name=excluded.name').run(id,name);
  }
  userEnv(id:string):Record<string,string> {
    return Object.fromEntries(this.db.prepare('SELECT key,value FROM user_env WHERE user=?').all(id).map(row=>[String(row.key),String(row.value)]));
  }
  managementNames(type:NodeType) {
    const names=type==='workspace'?['$.node.get']:['$.node.get','$.permissions.get','$.permissions.set'];
    if(type==='user') names.push('$.user.env.list','$.user.env.set','$.user.recovery.email.get','$.user.recovery.email.set');
    if(membershipTargets.includes(type)) names.push('$.memberships.list');
    if(type==='membership') names.push('$.membership.get');
    if(type==='app') names.push('$.app.http.get','$.app.http.set','$.app.profile.set');
    if(type==='profile') names.push('$.profile.scope.get','$.profile.scope.set');
    return names;
  }
  manage(actorId:string,id:string,method:string,data:any,ctx?:PermissionContext): {handled:boolean;result?:any;changed?:boolean} {
    const node=this.get(id);
    if(!node || !this.managementNames(node.type).includes(method)) return {handled:false};
    if(!this.contextAllows(actorId,ctx,id,'methods',method,data)) throw Error('Permission denied');
    let result:any={};
    let changed:boolean|undefined;
    if (method==='$.node.get') result={id,parentId:node.parentId,type:node.type,name:node.name,status:node.status};
    else if (method==='$.membership.get') result={targetId:node.targetId};
    else if (method==='$.user.recovery.email.get') result={email:node.email};
    else if (method==='$.user.recovery.email.set') {
      const email=data.email===null?null:emailKey(data.email);
      changed=email!==node.email;
      if (changed) this.db.prepare('UPDATE nodes SET email=? WHERE id=?').run(email,id);
    }
    else if (method==='$.user.env.list') result={env:this.userEnv(id)};
    else if (method==='$.user.env.set') {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(data.key) || data.key.startsWith('PAPPAI_') ||
        (data.value!==null && (typeof data.value!=='string' || data.value.includes('\0')))) throw Error('Invalid terminal environment');
      if(data.value===null) this.db.prepare('DELETE FROM user_env WHERE user=? AND key=?').run(id,data.key);
      else this.db.prepare('INSERT INTO user_env VALUES(?,?,?) ON CONFLICT(user,key) DO UPDATE SET value=excluded.value').run(id,data.key,data.value);
    }
    else if (method==='$.profile.scope.get') result={scope:node.scope};
    else if(method==='$.profile.scope.set') {
      if (!Array.isArray(data.scope) || !validNodes(data.scope)) throw Error('Invalid profile scope');
      this.db.prepare('UPDATE nodes SET scope=? WHERE id=?').run(JSON.stringify(data.scope),id);
    } else if(method==='$.app.profile.set') {
      if (data.profile!==null && (typeof data.profile!=='string' || this.get(data.profile)?.type!=='profile'))
        throw Error('Invalid APP profile');
      this.db.prepare('UPDATE nodes SET profile=? WHERE id=?').run(data.profile,id);
    } else if (method==='$.permissions.get') {
      const snapshot=this.db.prepare('SELECT rules FROM migrated_profile_methods WHERE node=?').get(id);
      result={permissions:node.permissions,...(snapshot && {migratedProfileMethods:storedPermissions(String(snapshot.rules))})};
    }
    else if(method==='$.permissions.set') {
      validatePermissions(data.permissions);
      changed=!isDeepStrictEqual(data.permissions,node.permissions) ||
        !!this.db.prepare('SELECT 1 FROM migrated_profile_methods WHERE node=?').get(id);
      if (changed) {
        this.db.prepare('UPDATE nodes SET permissions=? WHERE id=?').run(JSON.stringify(data.permissions),id);
        this.clearPermissionPaths();
      }
    } else if(method==='$.app.http.get') result={name:node.httpName};
    else if(method==='$.app.http.set') this.setHttpName(id,data.name);
    else if(method==='$.memberships.list') result=this.activeMemberships(node).map(({id,parentId,type,name,status})=>
      ({id,parentId,type,name,status}));
    return {handled:true,result,...(changed!==undefined && {changed})};
  }

  visible(actorId: string, ctx?:PermissionContext): DirectoryEntry[] {
    this.validateContext(actorId,ctx);
    const actor=this.get(actorId);
    if(!activeCaller(actor)) return [];
    if (actor.profile) { try { this.profileFor(actor); } catch { return []; } }
    const index=new Map<string,PolicyNode & {targetId?:string}>();
    for(const row of this.db.prepare('SELECT id,parentId,type,name,status,permissions,targetId FROM nodes ORDER BY rowid').all()){
      const n=row as Omit<PolicyNode,'permissions'> & {permissions:string;targetId?:string};
      index.set(n.id,{...n,permissions:JSON.parse(n.permissions)});
    }
    const lookup=(id:string)=>index.get(id);
    const ownerPath=(owner:PolicyNode)=>({rules:owner.permissions,ids:lineage(owner,lookup).map(n=>n.id)});
    const paths=(subject:NodeRecord)=>({id:subject.id,paths:this.paths(subject).map(chain=>chain.map(ownerPath))});
    const subjects=[paths(actor)];
    for (const layer of ctx ?? []) {
      for (const id of layer.subjects) subjects.push(paths(this.get(id)!));
      if (layer.clientId) subjects.push({id:actorId,paths:[[ownerPath(this.activeClient(layer.clientId))]]});
      if (layer.permissions) subjects.push({id:actorId,paths:[[{...ownerPath(actor),rules:layer.permissions}]]});
    }
    const entries=new Map<string,DirectoryEntry>();
    for(const node of index.values()) {
      const chain=lineage(node,lookup), ids=chain.map(n=>n.id);
      if(!subjects.every(subject=>subject.paths.some(path=>path.every(o=>
        allowsAtLevel(o.rules,o.ids,ids,node.type,subject.id,undefined,'discover',undefined,undefined,this.liveGraph))))) continue;
      for(const n of chain.reverse()) if(!entries.has(n.id)) {
        const {id,parentId,type,name,status,targetId}=n;
        entries.set(id,{id,parentId,type,name,...(['app','user','profile','client','membership'].includes(type)?{status}:{}),
          ...(type==='membership' && targetId ? {targetId}:{})});
      }
    }
    return [...entries.values()];
  }
}
