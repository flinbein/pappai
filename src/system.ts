// System methods ($.*) reached through the call operation.
import { Ajv, type ValidateFunction } from 'ajv';
import { accountsCaller, addHolder, byParties, cloneSource, decideCall, leaseSet, lendToHolders, lendToNewHolder, moveSource, newLease, notThroughLease, ownerProtected, ownersOnly, unlessInput,
  type Access, type Needs, type Restriction, type Subject, type Verdict } from './access.ts';
import { activeMemberships } from './authorize.ts';
import { appUrl, httpAllowed } from './app-host.ts';
import { manifestSchema, permissionsSchema } from './setting-schemas.ts';
import type { Connection, Context } from './connection.ts';
import type { NodeType } from './db.ts';
import { atField, PappaiError } from './protocol.ts';
import { computeEnv, validateEnv } from './env.ts';
import { validateFiles } from './files-format.ts';
import { contractOf, validateManifest } from './manifest.ts';
import { listSecrets, setSecret } from './secrets.ts';
import { mailer } from './mail.ts';
import { requestLink } from './auth.ts';
import { accountView, createAccount, listAccounts, deleteAccount, requireAccount, revokeAccount, setEmail, setOwner } from './accounts.ts';
import { filesState } from './files-state.ts';
import { computeKeys } from './keys.ts';
import { validateRules, type Action } from './rules.ts';
import type { Snapshot } from './tree.ts';
import { limitsSchema } from './cgroups.ts';

type Handler = (conn: Connection, node: string, input: any) => unknown;
// access: rights and prohibitions of the subject that the rules do not know; needs: further actions the method consists
// of. Both are decided in src/access.ts before the handler runs; handlers never look at permissions.
// describe: a richer schema for help only (forms); the handler and schema still decide what is valid.
type Method = {readOnly: boolean; types: NodeType[]; plus?: boolean; schema: object; describe?: object; handler: Handler; access?: Access; needs?: Needs};

const ajv = new Ajv({strict: true, allErrors: false});
const id = {type: 'string', minLength: 1};
const nullableString = {type: ['string', 'null']};
const version = {type: 'integer', minimum: 1};
const obj = (properties: Record<string, object> = {}, required: string[] = []) => ({type: 'object', additionalProperties: false, properties, required});
const creation = (extra: Record<string, object> = {}, required: string[] = []) =>
  obj({name: {type: 'string'}, icon: nullableString, description: nullableString, permissions: {}, files: {}, env: {}, ...extra}, ['name', ...required]);

const invalid = (message: string) => new PappaiError('pappai.invalid_input', message);
const ALL: NodeType[] = ['workspace', 'team', 'user', 'app', 'lease'];
const SETTABLE: NodeType[] = ['team', 'user', 'app'];
const FILE_NODES: NodeType[] = ['workspace', 'team', 'user', 'app'];
// The workspace takes its defaults from the service configuration (spec 8.7, 14).
const LIMIT_NODES: NodeType[] = ['team', 'user', 'app', 'lease'];

// Active memberships of every node, for change notifications.
function allMemberships(conn: Connection): Map<string, Set<string>> {
  const snap = conn.ctx.tree.snapshot();
  const out = new Map<string, Set<string>>();
  for (const member of snap.groupsOf.keys()) out.set(member, new Set(activeMemberships(snap, member, isReadOnly)));
  return out;
}

// Nodes whose permission paths may change when the given roots change: their subtrees and, transitively, members of groups there.
function affected(snap: Snapshot, roots: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const queue = [...roots];
  while (queue.length) {
    const n = queue.pop()!;
    if (out.has(n) || !snap.nodes.has(n)) continue;
    out.add(n);
    queue.push(...(snap.children.get(n) ?? []), ...(snap.members.get(n) ?? []));
  }
  return out;
}

// Runs a change and emits $.memberships.changed and $.access.changed for what it affected. A structural change
// (move, delete, clone, members) can change what selectors such as `&`, `^`, `G/*` or an ID select in rules
// anywhere in the tree, so it notifies every node: correctness over precision.
function change<T>(conn: Connection, roots: string[], fn: () => T, structural = false): T {
  const before = allMemberships(conn);
  const result = fn();
  const after = allMemberships(conn);
  const {bus, tree} = conn.ctx;
  const touched = new Set(roots);
  for (const member of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(member) ?? new Set(), now = after.get(member) ?? new Set();
    for (const g of now) if (!was.has(g)) { bus.emit(member, '$.memberships.changed', {group: g, action: 'added'}); touched.add(member); }
    for (const g of was) if (!now.has(g) && tree.get(member)) { bus.emit(member, '$.memberships.changed', {group: g, action: 'removed'}); touched.add(member); }
  }
  const snap = tree.snapshot();
  for (const n of structural ? snap.nodes.keys() : affected(snap, touched)) bus.emit(n, '$.access.changed', {}, snap);
  return result;
}

function nodeView(conn: Connection, node: string) {
  const n = conn.ctx.tree.snapshot().nodes.get(node)!;
  return {id: n.id, type: n.type, name: n.name, icon: n.icon, description: n.description, parentId: n.parentId, version: n.version,
    ...(n.type === 'user' ? {account: n.account} : {})};
}

function create(type: 'team' | 'app' | 'user'): Handler {
  return (conn, parent, input) => {
    const permissions = 'permissions' in input ? atField('permissions', () => validateRules(input.permissions)) : undefined;
    const files = 'files' in input ? atField('files', () => validateFiles(input.files)) : undefined;
    const env = 'env' in input ? atField('env', () => validateEnv(input.env)) : undefined;
    const node = conn.ctx.tree.create(parent, type, {...input, permissions, files, env});
    conn.ctx.bus.emit(node.id, '$.node.created', {parentId: parent});
    return {id: node.id};
  };
}

const LEASE_SCHEMA = obj({name: {type: 'string'}, icon: nullableString, description: nullableString, to: {type: 'array', items: id, minItems: 1},
  rpc: {}, files: {}, exec: {}, delegate: {}, expires: {type: ['string', 'null']}, bind: {enum: ['process', 'app']}}, ['name', 'to']);

export const SYSTEM_METHODS: Record<string, Method> = {
  '$.node.get': {readOnly: true, types: ALL, schema: obj(), handler: (conn, node) => nodeView(conn, node), access: byParties('lessor', 'holder')},
  '$.node.set': {readOnly: false, types: ALL, schema: obj({name: {type: 'string'}, icon: nullableString, description: nullableString, baseVersion: version}),
    handler: (conn, node, {baseVersion, ...fields}) => {
      const updated = conn.ctx.tree.update(node, fields, baseVersion);
      conn.ctx.bus.emit(node, '$.node.changed', {fields: Object.keys(fields)});
      return {version: updated.version};
    }},
  '$.node.delete': {readOnly: false, types: ['team', 'user', 'app', 'lease'], schema: obj(), access: byParties('lessor', 'holder'),
    handler: (conn, node) => change(conn, [], () => {
      const before = conn.ctx.tree.snapshot();
      // Running apps in the subtree stop before their nodes disappear.
      const subtree = [node];
      for (let i = 0; i < subtree.length; i++) subtree.push(...(before.children.get(subtree[i]) ?? []));
      for (const id of subtree) if (before.nodes.get(id)?.type === 'app') { try { conn.ctx.apps?.stop(id); } catch { /* not configured */ } }
      const leases = conn.ctx.leases.inSubtree(subtree);
      const chain = [...conn.ctx.tree.ancestors(node).reverse(), node];
      const removed = conn.ctx.tree.remove(node);
      conn.ctx.cgroups?.remove(chain);
      conn.ctx.leases.removed(leases, node, conn.identity.owner ? '~' : conn.identity.nodeId);
      for (const r of removed) conn.ctx.bus.emit(r, '$.node.deleted', {}, before);
      const gone = new Set(removed);
      for (const g of new Set(removed.flatMap(r => before.groupsOf.get(r) ?? []))) if (!gone.has(g)) conn.ctx.bus.emit(g, '$.members.changed', {});
      return {};
    }, true)},
  '$.new.team': {readOnly: false, types: ['workspace', 'team'], plus: true, schema: creation(), handler: create('team')},
  '$.new.app': {readOnly: false, types: ['workspace', 'team'], plus: true, schema: creation(), handler: create('app')},
  '$.new.user': {readOnly: false, types: ['workspace', 'team'], plus: true, schema: creation({account: id}, ['account']),
    handler: (conn, parent, input) => { requireAccount(conn.ctx, input.account); return create('user')(conn, parent, input); }},
  '$.accounts.list': {readOnly: true, types: ['workspace'], schema: obj({email: {type: 'string', maxLength: 254}}), access: accountsCaller,
    handler: (conn, _node, input) => ({accounts: listAccounts(conn.ctx, input?.email).map(a => accountView(conn.ctx, a))})},
  '$.accounts.get': {readOnly: true, types: ['workspace'], schema: obj({account: id}, ['account']), access: accountsCaller,
    handler: (conn, _node, {account}) => accountView(conn.ctx, requireAccount(conn.ctx, account))},
  '$.accounts.create': {readOnly: false, types: ['workspace'], schema: obj({email: {type: 'string'}, owner: {type: 'boolean'}}, ['email']),
    access: unlessInput(accountsCaller, ask => !!ask.input?.owner),
    handler: (conn, _node, {email, owner}) => {
      const a = createAccount(conn.ctx, email, !!owner, {user: conn.identity.owner ? null : conn.identity.nodeId, account: conn.identity.account ?? null});
      conn.ctx.bus.emit('~', '$.accounts.changed', {account: a.id});
      return {id: a.id};
    }},
  '$.accounts.delete': {readOnly: false, types: ['workspace'], schema: obj({account: id}, ['account']), access: ownerProtected,
    handler: (conn, _node, {account}) => {
      for (const u of deleteAccount(conn.ctx, account)) {
        conn.ctx.bus.emit(u, '$.lifecycle.changed', {status: 'error', reason: 'account deleted'});
        conn.ctx.users.closeAll(u);
      }
      conn.ctx.bus.emit('~', '$.accounts.changed', {account});
      return {};
    }},
  '$.accounts.revoke': {readOnly: false, types: ['workspace'], schema: obj({account: id}, ['account']), access: ownerProtected,
    handler: (conn, _node, {account}) => { revokeAccount(conn.ctx, account); conn.ctx.bus.emit('~', '$.accounts.changed', {account}); return {}; }},
  '$.accounts.setEmail': {readOnly: false, types: ['workspace'], schema: obj({account: id, email: {type: 'string'}}, ['account', 'email']), access: ownersOnly,
    handler: (conn, _node, {account, email}) => {
      const old = requireAccount(conn.ctx, account).email;
      setEmail(conn.ctx, account, email);
      // The old address is told (in the background; no SMTP means no notice).
      mailer(conn.ctx)?.({to: old, subject: 'Your pappai email changed', text: `An owner changed the email address of your pappai account to ${requireAccount(conn.ctx, account).email}.`})
        .catch(e => console.error('[pappai] cannot send a notice:', e?.message ?? e));
      conn.ctx.bus.emit('~', '$.accounts.changed', {account});
      return {};
    }},
  // Emails the account's own address an enroll link (as the sign-in page does) and never returns the token, so nobody
  // signs in on behalf of someone else. Shares the limit of that address.
  '$.accounts.link': {readOnly: false, types: ['workspace'], schema: obj({account: id}, ['account']), access: accountsCaller,
    handler: (conn, _node, {account}) => requestLink(conn.ctx, requireAccount(conn.ctx, account).email)},
  '$.accounts.setOwner': {readOnly: false, types: ['workspace'], schema: obj({account: id, owner: {type: 'boolean'}}, ['account', 'owner']), access: ownersOnly,
    handler: (conn, _node, {account, owner}) => { setOwner(conn.ctx, account, owner); conn.ctx.bus.emit('~', '$.accounts.changed', {account}); return {}; }},
  '$.new.lease': {readOnly: false, types: ['app', 'user'], plus: true, schema: LEASE_SCHEMA,
    // The lessor itself may lend; a connection through a lease never creates one.
    access: newLease, needs: lendToHolders,
    handler: (conn, lessor, input) => conn.ctx.leases.create(conn, lessor, input)},
  '$.lease.get': {readOnly: true, types: ['lease'], schema: obj(), access: byParties('lessor', 'holder'),
    handler: (conn, node) => conn.ctx.leases.view(conn.ctx.leases.get(node)!)},
  '$.lease.set': {readOnly: false, types: ['lease'], schema: obj({exec: {}, delegate: {}, expires: {type: ['string', 'null']}}),
    access: leaseSet,
    handler: (conn, node, input) => conn.ctx.leases.set(node, input)},
  '$.lease.holders.add': {readOnly: false, types: ['lease'], schema: obj({node: id}, ['node']),
    access: addHolder, needs: lendToNewHolder,
    handler: (conn, node, input) => conn.ctx.leases.addHolder(conn, node, input.node)},
  '$.new.move': {readOnly: false, types: ['workspace', 'team'], plus: true, schema: obj({node: id}, ['node']), needs: moveSource,
    handler: (conn, dest, {node}) => {
      return change(conn, [node], () => {
        conn.ctx.tree.move(node, dest);
        conn.ctx.bus.emit(node, '$.node.changed', {fields: ['parentId']});
        return {};
      }, true);
    }},
  '$.new.clone': {readOnly: false, types: ['workspace', 'team'], plus: true, schema: obj({node: id, name: {type: 'string'}}, ['node']), needs: cloneSource,
    handler: (conn, dest, {node, name}) => {
      return change(conn, [], () => {
        const copy = conn.ctx.tree.clone(node, dest, name);
        conn.ctx.bus.emit(copy.id, '$.node.created', {parentId: dest});
        return {id: copy.id};
      }, true);
    }},
  '$.permissions.get': {readOnly: true, types: [...SETTABLE, 'lease'], schema: obj(), access: byParties('lessor'), handler: (conn, node) => conn.ctx.tree.permissions(node)},
  '$.permissions.set': {readOnly: false, types: [...SETTABLE, 'lease'], access: byParties('lessor'), schema: obj({permissions: {}, baseVersion: version}, ['permissions']),
    describe: obj({permissions: permissionsSchema, baseVersion: version}, ['permissions']),
    handler: (conn, node, {permissions, baseVersion}) => change(conn, [node], () => {
      const v = conn.ctx.tree.setPermissions(node, atField('permissions', () => validateRules(permissions)), baseVersion);
      conn.ctx.bus.emit(node, '$.permissions.changed', {});
      return {version: v};
    })},
  '$.files.get': {readOnly: true, types: [...FILE_NODES, 'lease'], schema: obj(), access: byParties('lessor'),
    // A lease of everything reads back as `true`: its open rule alone would withdraw the whole /tmp when set again.
    handler: (conn, node) => ({...conn.ctx.tree.files(node), ...(kindOf(conn, node) === 'lease' && conn.ctx.leases.get(node)?.tmp ? {files: true} : {})})},
  '$.files.set': {readOnly: false, types: [...FILE_NODES, 'lease'], schema: obj({files: {}, baseVersion: version}, ['files']), access: byParties('lessor'),
    handler: (conn, node, {files, baseVersion}) => change(conn, [node], () => {
      const isLease = conn.ctx.tree.get(node)!.type === 'lease';
      const whole = isLease && files === true;
      const v = conn.ctx.tree.setFiles(node, whole ? {open: [{action: 'open'}]} : atField('files', () => validateFiles(files, {lease: isLease})), baseVersion);
      if (isLease) conn.ctx.leases.filesChanged(node, whole);
      // Exclusions may have changed: forget the remembered directories of this subtree.
      const subtree = [node];
      const snap = conn.ctx.tree.snapshot();
      for (let i = 0; i < subtree.length; i++) subtree.push(...(snap.children.get(subtree[i]) ?? []));
      const forget = conn.ctx.db.prepare('DELETE FROM exclusions WHERE node_id = ?');
      for (const id of subtree) forget.run(id);
      conn.ctx.bus.emit(node, '$.files.changed', {});
      return {version: v};
    })},
  '$.files.state': {readOnly: true, types: [...FILE_NODES, 'lease'], schema: obj(), access: byParties('lessor'),
    handler: (conn, node) => {
      const snap = conn.ctx.tree.snapshot();
      const lease = kindOf(conn, node) === 'lease' ? conn.ctx.leases.get(node) : undefined;
      return filesState(snap, computeKeys(snap), node, lease && {whole: lease.tmp, source: path => conn.ctx.leases.tmpSource(lease, path)});
    }},
  '$.lifecycle.get': {readOnly: true, types: ['app', 'lease', 'user'], schema: obj(), access: byParties('lessor', 'holder'),
    handler: (conn, node) => kindOf(conn, node) === 'lease' ? conn.ctx.leases.status(node) : kindOf(conn, node) === 'user' ? conn.ctx.users.status(node) : requireApps(conn).status(node)},
  '$.lifecycle.start': {readOnly: false, types: ['app', 'lease', 'user'], schema: obj(), access: byParties('lessor'),
    handler: (conn, node) => kindOf(conn, node) === 'lease' ? conn.ctx.leases.resume(node) : kindOf(conn, node) === 'user' ? conn.ctx.users.start(node) : requireApps(conn).start(node)},
  '$.lifecycle.stop': {readOnly: false, types: ['app', 'lease', 'user'], schema: obj(), access: byParties('lessor'),
    handler: (conn, node) => kindOf(conn, node) === 'lease' ? conn.ctx.leases.suspend(node) : kindOf(conn, node) === 'user' ? conn.ctx.users.stop(node) : requireApps(conn).stop(node)},
  '$.lifecycle.restart': {readOnly: false, types: ['app'], schema: obj(), handler: (conn, node) => requireApps(conn).restart(node)},
  '$.app.get': {readOnly: true, types: ['app'], schema: obj(),
    handler: (conn, node) => { const a = conn.ctx.tree.app(node); return {status: a.status, reason: a.reason, manifestVersion: a.version}; }},
  // The right to open a setup session is the right to configure the APP (equivalent to sudo on it).
  '$.app.setup': {readOnly: false, types: ['app'], schema: obj(), access: notThroughLease,
    handler: (conn, node) => conn.ctx.leases.createSetup(conn, node)},
  // The APP's public URL (its own host, named by its ID) while it holds the http permit and apps.host is configured.
  '$.app.http.get': {readOnly: true, types: ['app'], schema: obj(),
    handler: (conn, node) => ({url: httpAllowed(conn.ctx, node) ? appUrl(conn.ctx, node) : null})},
  '$.app.manifest.get': {readOnly: true, types: ['app'], schema: obj(),
    handler: (conn, node) => { const a = conn.ctx.tree.app(node); return {manifest: a.manifest, version: a.version}; }},
  '$.app.configure': {readOnly: false, types: ['app'], schema: obj({manifest: {}, baseVersion: {type: 'integer', minimum: 0}}, ['manifest']),
    describe: obj({manifest: manifestSchema, baseVersion: {type: 'integer', minimum: 0}}, ['manifest']),
    handler: (conn, node, {manifest, baseVersion}) => {
      const m = validateManifest(manifest);
      const before = conn.ctx.tree.app(node).status;
      const v = conn.ctx.tree.setManifest(node, m, contractOf(m), baseVersion);
      conn.ctx.bus.emit(node, '$.app.manifest.changed', {version: v});
      conn.ctx.bus.emit(node, '$.app.contract.changed', {});
      if (before === 'unconfigured') conn.ctx.bus.emit(node, '$.lifecycle.changed', {status: 'stopped'});
      conn.ctx.apps?.reconfigured(node);
      return {version: v};
    }},
  '$.secrets.list': {readOnly: true, types: ['app'], schema: obj(), handler: (conn, node) => ({secrets: listSecrets(conn.ctx.db, node)})},
  '$.secrets.set': {readOnly: false, types: ['app'], schema: obj({key: {type: 'string'}, value: {type: ['string', 'null']}}, ['key', 'value']),
    handler: (conn, node, {key, value}) => {
      setSecret(conn.ctx.db, node, key, value);
      conn.ctx.bus.emit(node, '$.secrets.changed', {key});
      return {restartRequired: conn.ctx.apps?.usesSecret?.(node, key) ?? false};
    }},
  '$.env.get': {readOnly: true, types: FILE_NODES, schema: obj(), handler: (conn, node) => conn.ctx.tree.env(node)},
  '$.env.set': {readOnly: false, types: FILE_NODES, schema: obj({env: {}, baseVersion: version}, ['env']),
    handler: (conn, node, {env, baseVersion}) => {
      const v = conn.ctx.tree.setEnv(node, atField('env', () => validateEnv(env)), baseVersion);
      conn.ctx.bus.emit(node, '$.env.changed', {});
      return {version: v};
    }},
  '$.env.state': {readOnly: true, types: FILE_NODES, schema: obj(),
    handler: (conn, node) => {
      const snap = conn.ctx.tree.snapshot();
      const keys = computeKeys(snap);
      const own = computeEnv(snap, keys, node);
      const parentId = snap.nodes.get(node)!.parentId;
      return {vars: own.vars, errors: own.errors, parent: parentId ? computeEnv(snap, keys, parentId).vars : {}};
    }},
  '$.limits.get': {readOnly: true, types: LIMIT_NODES, schema: obj(), handler: (conn, node) => conn.ctx.tree.limits(node)},
  '$.limits.set': {readOnly: false, types: LIMIT_NODES, schema: obj({limits: limitsSchema(), baseVersion: version}, ['limits']),
    describe: obj({limits: limitsSchema(true), baseVersion: version}, ['limits']),
    handler: (conn, node, {limits, baseVersion}) => {
      const v = conn.ctx.tree.setLimits(node, limits, baseVersion);
      conn.ctx.cgroups?.applyIfPresent([...conn.ctx.tree.ancestors(node).reverse(), node], limits);
      conn.ctx.bus.emit(node, '$.limits.changed', {});
      return {version: v};
    }},
  '$.limits.state': {readOnly: true, types: LIMIT_NODES, schema: obj(),
    handler: (conn, node) => ({...conn.ctx.tree.limits(node), usage: conn.ctx.cgroups?.usage([...conn.ctx.tree.ancestors(node).reverse(), node]) ?? null})},
  '$.members.get': {readOnly: true, types: ['team'], schema: obj(), handler: (conn, node) => conn.ctx.tree.members(node)},
  '$.members.add': {readOnly: false, types: ['team'], schema: obj({node: id}, ['node']),
    handler: (conn, group, {node}) => setMembers(conn, group, [...conn.ctx.tree.members(group).members, node])},
  '$.members.remove': {readOnly: false, types: ['team'], schema: obj({node: id}, ['node']),
    handler: (conn, group, {node}) => {
      const current = conn.ctx.tree.members(group);
      // Removing a node that is not listed changes nothing: no new version, no events.
      return current.members.includes(node) ? setMembers(conn, group, current.members.filter(m => m !== node)) : current;
    }},
  '$.members.set': {readOnly: false, types: ['team'], schema: obj({members: {type: 'array', items: id}, baseVersion: version}, ['members']),
    handler: (conn, group, {members, baseVersion}) => setMembers(conn, group, members, baseVersion)},
  '$.memberships.list': {readOnly: true, types: SETTABLE, schema: obj(),
    handler: (conn, node) => ({groups: activeMemberships(conn.ctx.tree.snapshot(), node, isReadOnly)})},
};

// The system interfaces as `help` shows them: a document per interface (version, description, doc), the one-line
// descriptions of its methods and its events with their data schemas. tests/help.test.ts checks that every method
// above and every system event the code emits is listed here.
export const SYSTEM_VERSION = '1';
type Interface = {types: NodeType[]; plus?: boolean; description: string; doc: string; methods: Record<string, string>;
  rights?: Record<string, {description: string; doc: string}>;   // names used in permissions that are not methods
  events: Record<string, {description: string; data: object}>};
const none = obj();
const right = (name: string, verb: string) => ({description: `A right, not a method: to ${verb} this node elsewhere.`,
  doc: `Give it in \`methods\` of a permission on the node. To ${verb} the node, call \`$.new.${name}({node})\` on \`DEST/+\`: it needs a permission there and \`$.node.${name}\` here. \`checkPermissions\` accepts the name as a method.`});
const SETTINGS_DOC = (what: string) => `${what} \`get\` returns the stored value and its \`version\`; \`set\` replaces it as a whole and fails with \`pappai.conflict\` when \`baseVersion\` is stale.`;
export const INTERFACES: Record<string, Interface> = {
  '$.node': {types: ALL, description: 'The node itself: name, icon, description, place in the tree.',
    doc: 'Every node has it. `get` returns `id`, `type`, `name`, `icon`, `description`, `parentId`, `version` (and `account` for a USER). Moving and cloning are called on the destination: `$.new.move` and `$.new.clone` on `DEST/+`.',
    methods: {'$.node.get': 'Read the node.', '$.node.set': 'Change the name, icon or description.', '$.node.delete': 'Delete the node and its subtree.'},
    rights: {'$.node.move': right('move', 'move'), '$.node.clone': right('clone', 'copy')},
    events: {'$.node.created': {description: 'The node was created.', data: obj({parentId: nullableString}, ['parentId'])},
      '$.node.changed': {description: 'Fields of the node changed; a move reports parentId.', data: obj({fields: {type: 'array', items: {type: 'string'}}}, ['fields'])},
      '$.node.deleted': {description: 'The node was deleted.', data: none}}},
  '$.new': {types: ['workspace', 'team', 'app', 'user'], plus: true, description: 'Creating, moving and cloning nodes here.',
    doc: 'Called on the virtual child `NODE/+`, so the right to create is a `methods` permit on `NODE/+`. TEAMs, USERs and APPs are created under the workspace and TEAMs, leases under APPs and USERs.',
    methods: {'$.new.team': 'Create a TEAM.', '$.new.app': 'Create an APP.', '$.new.user': 'Create a USER bound to an account.', '$.new.lease': 'Lend part of this node\'s rights.',
      '$.new.move': 'Move a node here (needs the right $.node.move on it).', '$.new.clone': 'Clone a node here (needs the right $.node.clone on it).'},
    events: {}},
  '$.lifecycle': {types: ['app', 'lease', 'user'], description: 'Running state of an APP, a USER or a lease.',
    doc: 'An APP is `unconfigured`, `stopped`, `running`, `stopping` or `error`; a lease is running or suspended (`stopped`). A USER is `running`, `stopped` or `error` (its account was deleted). `restart` stops and starts a running APP in one step, which applies a new `network` permission or a changed secret; it reports `stopping`, `stopped` and `running`. A stopped USER cannot be used as an identity, its connections, terminals and processes end and the leases it lends are suspended; `start` brings it back, from `error` only while its account exists. The owner can always start a USER.',
    methods: {'$.lifecycle.get': 'Read the status.', '$.lifecycle.start': 'Start the APP or USER, or resume the lease.', '$.lifecycle.stop': 'Stop the APP or USER, or suspend the lease.',
      '$.lifecycle.restart': 'Stop a running APP and start it again.'},
    events: {'$.lifecycle.changed': {description: 'The status changed.', data: obj({status: {type: 'string'}, reason: {type: 'string'}}, ['status'])}}},
  '$.permissions': {types: [...SETTABLE, 'lease'], description: 'Permission rules of the node (a lease\'s rpc rules).',
    doc: SETTINGS_DOC('The rules decide what the node may do to others.'),
    methods: {'$.permissions.get': 'Read the rules.', '$.permissions.set': 'Replace the rules.'},
    events: {'$.permissions.changed': {description: 'The rules changed.', data: none}}},
  '$.files': {types: [...FILE_NODES, 'lease'], description: 'File keys of the node.',
    doc: SETTINGS_DOC('File settings own, open and exclude file keys.') + ' `state` returns the computed keys and mounts.',
    methods: {'$.files.get': 'Read the file settings.', '$.files.set': 'Replace the file settings.', '$.files.state': 'Read the computed file keys.'},
    events: {'$.files.changed': {description: 'The file settings changed.', data: none}}},
  '$.env': {types: FILE_NODES, description: 'Environment variables of the node.',
    doc: SETTINGS_DOC('Variables flow down the tree.') + ' `state` returns the computed variables, errors and the parent\'s values.',
    methods: {'$.env.get': 'Read the variables.', '$.env.set': 'Replace the variables.', '$.env.state': 'Read the computed variables.'},
    events: {'$.env.changed': {description: 'The variables changed.', data: none}}},
  '$.limits': {types: LIMIT_NODES, description: 'Resource limits of the node.',
    doc: SETTINGS_DOC('Limits are `memory` in bytes (an integer, at least 1048576), `cpu` in cores and `processes` as a count.') + ' `state` adds the current usage: `memory` in bytes, `pids` and `cpuUsec`.',
    methods: {'$.limits.get': 'Read the limits.', '$.limits.set': 'Replace the limits.', '$.limits.state': 'Read the limits and the usage.'},
    events: {'$.limits.changed': {description: 'The limits changed.', data: none}}},
  '$.members': {types: ['team'], description: 'Members of a TEAM acting as a group.',
    doc: SETTINGS_DOC('A member gets the group\'s file keys and permits when its own levels accept the membership.'),
    methods: {'$.members.get': 'Read the member list.', '$.members.add': 'Add a member.', '$.members.remove': 'Remove a member.', '$.members.set': 'Replace the member list.'},
    events: {'$.members.changed': {description: 'The member list changed.', data: none}}},
  '$.memberships': {types: SETTABLE, description: 'Groups the node is an active member of.',
    doc: '`list` returns the groups whose membership is active: listed in `members` and accepted by the node and its ancestors.',
    methods: {'$.memberships.list': 'List the active memberships.'},
    events: {'$.memberships.changed': {description: 'A membership became active or inactive.', data: obj({group: id, action: {enum: ['added', 'removed']}}, ['group', 'action'])}}},
  '$.access': {types: ALL, description: 'Changes of the node\'s effective rights.',
    doc: 'Events only: `changed` tells that the node\'s effective rights or file keys may have changed and should be recomputed.',
    methods: {},
    events: {'$.access.changed': {description: 'Effective rights or file keys may have changed.', data: none}}},
  '$.secrets': {types: ['app'], description: 'Secrets of an APP.',
    doc: 'Values are never read back; only substitutions at launch use them. `set` with `null` deletes a secret and answers whether a running process uses it.',
    methods: {'$.secrets.list': 'List the keys and change times.', '$.secrets.set': 'Set or delete a secret.'},
    events: {'$.secrets.changed': {description: 'A secret changed.', data: obj({key: {type: 'string'}}, ['key'])}}},
  '$.app': {types: ['app'], description: 'The APP\'s manifest, setup and HTTP address.',
    doc: '`configure` replaces the manifest (`baseVersion` 0 for the first one) and restarts a running APP. The contract is the features of the manifest, including run-time `update` layers; `contract.changed` tells that `help` of the APP may answer differently.',
    methods: {'$.app.get': 'Read the status and the manifest version.', '$.app.setup': 'Open a setup session (as good as the right to configure the APP).', '$.app.http.get': 'Read the public URL.',
      '$.app.manifest.get': 'Read the manifest.', '$.app.configure': 'Replace the manifest.'},
    events: {'$.app.manifest.changed': {description: 'The manifest changed.', data: obj({version: version}, ['version'])},
      '$.app.contract.changed': {description: 'The contract (features) changed.', data: none}}},
  '$.lease': {types: ['lease'], description: 'A lease: rights of an APP or USER lent to others.',
    doc: 'The lessor and the holders reach the lease from their own connections. Holders also receive `pappai.lease.*` events without a subscription.',
    methods: {'$.lease.get': 'Read the lease.', '$.lease.set': 'Change exec, delegate or expiry.', '$.lease.holders.add': 'Add a holder.'},
    events: {'$.lease.changed': {description: 'The lease changed.', data: none}}},
  '$.accounts': {types: ['workspace'], description: 'Accounts of people, outside the tree.',
    doc: 'Only USERs (by their permits) and owners call these. Changing an email or the owner flag needs an owner.',
    methods: {'$.accounts.list': 'List accounts.', '$.accounts.get': 'Read an account.', '$.accounts.create': 'Create an account.',
      '$.accounts.delete': 'Delete an account.', '$.accounts.revoke': 'Revoke an account\'s keys and sessions.', '$.accounts.setEmail': 'Change an account\'s email.',
      '$.accounts.link': 'Email the account an enroll link.', '$.accounts.setOwner': 'Grant or remove owner rights.'},
    events: {'$.accounts.changed': {description: 'An account changed.', data: obj({account: id}, ['account'])}}},
};

export type CatalogEntry = {type: 'method' | 'event' | 'document'; version?: string; description?: string; doc?: string; readOnly?: boolean;
  streams?: object; lease?: true | string; schema?: Record<string, object>; hints?: object};

// The system part of a node's catalog: the interfaces of its type (of NODE/+ when virtual), their methods and events.
export function systemCatalog(type: NodeType, virtual: boolean): Map<string, CatalogEntry> {
  const out = new Map<string, CatalogEntry>();
  for (const [name, i] of Object.entries(INTERFACES)) {
    if (!!i.plus !== virtual || !i.types.includes(type)) continue;
    out.set(name, {type: 'document', version: SYSTEM_VERSION, description: i.description, doc: i.doc});
    for (const [m, description] of Object.entries(i.methods)) {
      const spec = SYSTEM_METHODS[m];
      if (spec.types.includes(type)) out.set(m, {type: 'method', version: SYSTEM_VERSION, description, readOnly: spec.readOnly, schema: {input: spec.describe ?? spec.schema}});
    }
    for (const [r, {description, doc}] of Object.entries(i.rights ?? {})) out.set(r, {type: 'document', version: SYSTEM_VERSION, description, doc});
    for (const [e, {description, data}] of Object.entries(i.events)) out.set(e, {type: 'event', version: SYSTEM_VERSION, description, schema: {data}});
  }
  return out;
}

const kindOf = (conn: Connection, node: string) => conn.ctx.tree.get(node)?.type;

function requireApps(conn: Connection) {
  if (!conn.ctx.apps) throw new PappaiError('pappai.failed', 'The application runtime is not available');
  return conn.ctx.apps;
}

function setMembers(conn: Connection, group: string, members: string[], baseVersion?: number) {
  return change(conn, [group], () => {
    conn.ctx.tree.setMembers(group, members, baseVersion);
    conn.ctx.bus.emit(group, '$.members.changed', {});
    return conn.ctx.tree.members(group);
  }, true);
}

export function isReadOnly(_node: string, method: string): boolean {
  return SYSTEM_METHODS[method]?.readOnly ?? false;
}

const validators = new Map<string, ValidateFunction>();
function validateInput(method: string, input: unknown) {
  let fn = validators.get(method);
  if (!fn) validators.set(method, fn = ajv.compile(SYSTEM_METHODS[method].schema));
  if (!fn(input)) {
    const e = fn.errors![0];
    throw new PappaiError('pappai.invalid_input', `Invalid input${e.instancePath ? ' at ' + e.instancePath : ''}: ${e.message}`, {path: e.instancePath});
  }
}

export const versionMismatch = (name: string, wanted: string, actual: string) =>
  new PappaiError('pappai.version_mismatch', `${name} has version ${actual}, not ${wanted}`, {version: actual});

const RIGHTS = new Map(Object.values(INTERFACES).flatMap(i => Object.keys(i.rights ?? {})).map(r => [r, r.replace('$.node.', '$.new.')]));

// May the subject make this call (src/access.ts)? A name that is no system method is decided by the rules alone.
export const mayCall = (ctx: Context, snap: Snapshot, who: Subject, action: Extract<Action, {type: 'call'}>, withoutData = false): Verdict =>
  decideCall(ctx, snap, who, action, Object.hasOwn(SYSTEM_METHODS, action.method) ? SYSTEM_METHODS[action.method] : undefined, isReadOnly, withoutData);

// Throws unless the caller and every node that restricts the call (restrictPermissions) may make it.
export function requireCall(conn: Connection, action: Extract<Action, {type: 'call'}>, restrictedBy: Restriction[]): void {
  const snap = conn.ctx.tree.snapshot();
  const own = mayCall(conn.ctx, snap, {id: conn.identity.nodeId, owner: conn.identity.owner}, action);
  if (own.decision !== 'allowed') throw new PappaiError('pappai.permission_denied', own.message ?? `Not allowed to call ${action.method} on ${action.node}`);
  for (const {id} of restrictedBy) {
    const v = mayCall(conn.ctx, snap, {id, owner: false}, action);
    if (v.decision !== 'allowed') throw new PappaiError('pappai.permission_denied', `The call is restricted by ${id}: ${v.message}`, {restrictedBy: id});
  }
}

export function callSystem(conn: Connection, node: string, method: string, input: unknown, version?: string, restrictedBy: Restriction[] = []): unknown {
  const spec = Object.hasOwn(SYSTEM_METHODS, method) ? SYSTEM_METHODS[method] : undefined;
  const virtual = node.endsWith('/+');
  const base = virtual ? node.slice(0, -2) : node;
  const target = conn.ctx.tree.get(base);
  if (!target) throw new PappaiError('pappai.not_found', `No node ${node}`);
  if (RIGHTS.has(method)) throw new PappaiError('pappai.not_found', `${method} is a right, not a method: call ${RIGHTS.get(method)} on DEST/+`);
  if (!spec || !!spec.plus !== virtual || !spec.types.includes(target.type)) throw new PappaiError('pappai.not_found', `Unknown method ${method} on ${node}`);
  if (version !== undefined && version !== SYSTEM_VERSION) throw versionMismatch(method, version, SYSTEM_VERSION);
  validateInput(method, input);
  requireCall(conn, {type: 'call', node, method, data: input}, restrictedBy);
  return spec.handler(conn, base, input);
}
