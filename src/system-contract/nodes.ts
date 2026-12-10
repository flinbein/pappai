import {document, event, method} from './feature.ts';
import {array, boolean, either, empty, id, nil, nodeName, nodeType, object, permissions as rules, scope, status, string} from './schema.ts';

const icon={type:'string',maxLength:64,description:'One Unicode emoji, including a complete multi-code-point sequence.'};
const iconValue=object({icon:either(icon,nil)});
const structuralSnapshot={name:string,type:nodeType,parentId:either(id,nil),status};
const structuralFields={...structuralSnapshot,icon};
const warning=either(
  object({code:{const:'STOP_UNCONFIRMED'},appIds:array(id)}),
  object({code:{const:'CLEANUP_PENDING'},runner:string}),
);

export const node = {
  '$.node.init': event('Local event: workspace initialization completed.', 'Only this node can receive this event. The controller sends it from the node to itself after runners initialize and manifest sources are restored.', empty),
  '$.node': document('Read node identity and observe creation.', 'Use $.node.get to identify the node and its structural parent. Subscribe to $.node.created to observe new children. On CLIENT, APP, USER and PROFILE the summary includes the same status returned by $.lifecycle.get.', '3'),
  '$.node.get': method('Read the ID, type, name, parent ID, status and custom icon.', 'Call with {}. The parentId identifies the structural parent. For a direct child of the workspace its value is "~". The icon is present when customized. Memberships are available separately through $.memberships.list.', empty,
    object({id,...structuralFields},['id',...Object.keys(structuralSnapshot)]),'2'),
  '$.node.setIcon': method('Set or reset the node icon.', 'Pass one Unicode emoji or null to restore the default. Returns the canonical icon or null. A change emits $.node.iconChanged.',iconValue,iconValue),
  '$.node.rename': method('Rename this node.', 'The ID and structural parent stay the same. USER names cannot be changed here.',object({name:nodeName}),empty),
  '$.node.delete': method('Delete this node and its structural descendants.', 'This permanently removes the node, its descendants, their managed data and memberships that point to them. WORKSPACE cannot be deleted. For TEAM, empty:true requires no children. Use force:true to proceed after an unconfirmed executor stop. Inspect warnings for unconfirmed stops and deferred runner cleanup.',object({force:boolean,empty:boolean},[]),object({warnings:array(warning)})),
  '$.node.nameChanged': event('The node was renamed.', 'Returns the new display name.',object({name:nodeName})),
  '$.node.iconChanged': event('The node icon changed.', 'Reports the canonical emoji or null after the change was saved.',iconValue),
  '$.node.created': event('This node was created or moved into a branch.', 'The payload describes the node at publication. A moved or cloned node includes its reason.',object({...structuralFields,reason:{enum:['moved','cloned']}},Object.keys(structuralSnapshot)),'3'),
  '$.node.deleted': event('This node was removed from its old branch.', 'The controller checks delivery using the tree before the deletion or move. A moved node includes reason moved.',object({...structuralFields,reason:{const:'moved'}},Object.keys(structuralSnapshot)),'2'),
  '$.node.contractChanged': event('The node’s advertised features changed.', 'The controller publishes {} from the affected node after applying a change to the features returned by help. Refresh help with features, doc and schema set to true to read the current contract. A pending manifest does not change the contract until it is applied.', empty),
};

export const lifecycle = {
  '$.lifecycle': document('Manage the lifecycle of this node.', 'Read get for the current status and subscribe to statusChanged for transitions. A working membership can delegate permissions once its target permits that membership. Only an APP can restart its execution via $.app.restart.'),
  '$.lifecycle.get': method('Read the current lifecycle status.', 'Returns {"status":"working"}, {"status":"stopped"}, {"status":"stopping"} or {"status":"error"}. An APP can be working without an active executor. Use $.app.executors.get for process counts.', empty, object({status})),
  '$.lifecycle.start': method('Allow execution, sign-in or use of a profile.', 'Call with {}. An APP begins accepting work after its runner and manifest checks succeed. A stopping APP must finish stopping first. A USER can sign in again with a registered passkey. A PROFILE can supply its saved credentials to new executors in scope. Starting a working node succeeds.', empty, empty),
  '$.lifecycle.stop': method('Stop execution, sign-in or use of a profile.', 'An APP rejects new work, clears its queue and retires executors. The call may return while status is stopping. Watch statusChanged for stopped or error. Stopping a USER revokes web sessions and closes all of its terminals, including CLI and shared tabs. Passkeys remain registered. Stopping a PROFILE revokes its use by active executors and retains its credentials.', empty, empty),
  '$.lifecycle.statusChanged': event('This node changed lifecycle status.', 'The node publishes the prior and current status after a transition. For example, {"previousStatus":"working","status":"stopping"}. Read $.lifecycle.get for the latest value after reconnecting.', object({previousStatus: status, status})),
};

const permissionsValue = object({permissions: rules});
export const permissions = {
  '$.permissions': document('Read and replace this node’s stored permission rules.', 'Rules are evaluated in order. Each level of an effective path must allow an operation. A permitted membership replaces its target and the target’s ancestors with the membership and its ancestors. Follow $.effectivePermissions.invalidated to know when a prior decision may need checking.'),
  '$.permissions.get': method('Read the rules stored on this node.', 'Returns {"permissions":null} for an unrestricted level or an ordered array in permissions. An empty array grants no additional capabilities. Parent rules and memberships participate when the controller checks a particular action.', empty, permissionsValue),
  '$.permissions.set': method('Replace all permission rules stored on this node.', 'Supply {"permissions":[...]} or {"permissions":null}. Selectors are relative to the rule owner. For example, {"permissions":[{"node":"./**","discover":true}]} allows discovering descendants at this level. The controller checks the rule syntax and rejects invalid selectors. A successful change emits $.permissions.changed.', permissionsValue, empty),
  '$.permissions.changed': event('The stored permission rules changed.', 'The node publishes an empty payload after committing different rules. Rule order matters. Authorized readers can call $.permissions.get for the current list.', empty),
};

export const effectivePermissions = {
  '$.effectivePermissions': document('Observe changes that can affect access checks.', 'Permissions depend on rules, tree position, direct and indirect memberships, and selectors. Subscribe on the node whose access you follow. After reconnecting, refresh the state visible to the caller.'),
  '$.effectivePermissions.invalidated': event('A previous access decision may have changed.', 'The affected node publishes {}. Repeat the relevant permission-dependent operation or refresh discover. Other paths may still grant the same operation. The payload discloses no rules or team IDs.', empty),
};

export const membership = {
  '$.membership': document('Read the membership target.', 'A membership links a node to this team for permission delegation. The target must allow the membership. The lifecycle reports this membership’s own status.'),
  '$.membership.get': method('Read this membership’s target ID.', 'Call with {}. The returned target ID is fixed when the membership is created. Discovering this membership also returns the targetId.',empty,object({targetId:id})),
};
export const memberships = {
  '$.memberships': document('Inspect the effective direct memberships of this node.', 'Manage a membership using its own lifecycle, permissions and node methods. Use discover to list memberships in a team.','2'),
  '$.memberships.list': method('List effective memberships pointing directly to this node.', 'Returns working memberships allowed by this node and its structural ancestors. Each entry uses the discover format. Its parentId identifies the receiving team.', empty,
    array(object({id,parentId:id,type:{const:'membership'},name:string,status,icon},['id','parentId','type','name','status'])),'2'),
  '$.memberships.changed': event('An effective direct membership was added or removed.', 'Reports the membership ID and action. To observe moves or changes in inherited access, follow $.effectivePermissions.invalidated.',object({membershipId:id,action:{enum:['added','removed']}})),
};

export const user = {
  '$.user.removeClient': method('Permanently revoke and delete a client.', 'Call on the USER that owns this CLIENT. The caller needs the method permit.',object({id}),empty),
  '$.user.createClient': method('Create a stopped client for this user.', 'Supply a name, then configure permissions and start the client. Issuing credentials requires separate browser consent.',object({name:nodeName}),object({id})),
  '$.user.env': document('Configure the default environment for web terminals.', 'Changes apply to new ordinary terminals launched by this USER.'),
  '$.user.env.list': method('Read the terminal environment defaults.', 'Returns saved overrides, including empty strings.',empty,object({env:{type:'object',additionalProperties:string}})),
  '$.user.env.set': method('Set or clear a terminal environment variable.', 'A null value deletes the entry. This changes programs run with the target USER’s authority, including authority from memberships.',object({key:{type:'string',pattern:'^(?!PAPPAI_)[A-Za-z_][A-Za-z0-9_]*$'},value:either(string,nil)}),empty),
  '$.user': document('Manage user connections and account recovery.', 'Use recovery to request registration of a new passkey. Manage sign-in availability with $.lifecycle. The USER’s sessions and its registered passkeys have separate lifetimes.', '2'),
  '$.user.recovery': document('Request an emailed passkey registration code.', 'Call send on the USER whose email should receive the code. The registration ceremony separately checks the $.user.passkeys.create permission. Complete registration in the web interface.'),
  '$.user.recovery.send': method('Send a one-time registration code to the user’s email.', 'Call with {}. A successful call completes after the mail transport accepts the message. The code expires after ten minutes. A permission check, rate limit or delivery failure can reject the request.', empty, nil),
  '$.user.recovery.email': document('Manage the recovery email address.', 'Read or set the email on this USER. Several USERs can use the same address.'),
  '$.user.recovery.email.get': method('Read the configured recovery email.', 'Returns the address or null.',empty,object({email:either(string,nil)})),
  '$.user.recovery.email.set': method('Set or clear the recovery email.', 'Pass a string to set the address or null to clear it. Existing codes and passkeys keep their current lifetimes.',object({email:either(string,nil)}),empty),
  '$.user.recovery.email.changed': event('The recovery email changed.', 'The USER publishes whether an address is configured.',object({configured:boolean})),
};
export const profile = {
  '$.profile': document('Manage an authorization profile and its scope.', 'Use scope to select consumers and $.lifecycle to enable or disable this PROFILE. Configure an installed runner’s credentials using the features it publishes on the PROFILE.', '2'),
  '$.profile.scope': document('Select APPs and terminal users eligible to use this profile.', 'Selectors are evaluated from this PROFILE against the consuming APP or the USER opening a Codex terminal. The profile must be working. Only an explicit administrator launch bypasses scope. The terminal also requires a method permit.'),
  '$.profile.scope.get': method('Read the ordered scope selectors.', 'Returns {"scope":[...]}. For example, ["team-id/*/&"] follows the direct membership links of that team. Use $.lifecycle.get to check whether the profile is working.', empty, object({scope})),
  '$.profile.scope.set': method('Replace the profile’s scope and recheck its use.', 'Supply the complete ordered selector array. The controller stops affected APP executors and closes sandboxed terminals that fall outside scope. An empty array revokes scope for all APPs and sandboxed terminals.', object({scope}), empty),
};
