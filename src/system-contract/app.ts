import {document, event, method} from './feature.ts';
import {array, boolean, count, either, empty, httpName, id, manifest, nil, object, ruleId,
  source, string, subscriptions as personalRules} from './schema.ts';

const pair=object({configuration:id,runner:id});
const dictionary={type:'object'};
export const app = {
  '$.app': document('Inspect and configure application execution.', 'Read get for the selected authorization profile, pending manifest changes and the last issue. Use executors for live capacity, manifest for configuration, http for public routing and profile to select credentials. Start and stop via $.lifecycle.', '2'),
  '$.app.get': method('Read the selected profile, pending manifest state and last issue.', 'Call with {}. A null lastIssue means no issue has been recorded. The profile field is present when a PROFILE is selected. manifestChanged is true while a validated candidate awaits application. Read $.lifecycle.get for status.', empty,
    object({profile: id, manifestChanged: boolean, lastIssue: either(string, nil)}, ['manifestChanged', 'lastIssue']), '2'),
  '$.app.lastIssueChanged': event('The APP’s recorded last issue changed.', 'The APP publishes {} when the recorded issue changes, including while stopped. Read $.app.get for the current value. Starting the APP preserves its last issue.', empty),
  '$.app.forceStart': method('Start after an unconfirmed executor exit.', 'Use only after checking the previous executor. It may still be running. This method requires a separate permit and accepts {}. Normal starts use $.lifecycle.start. A runner or manifest failure can still prevent startup.', empty, empty),
  '$.app.restart': method('Restart execution and preserve queued work.', 'The APP must be working. The controller checks the manifest and retires a running persistent executor. A repeated request during restart succeeds. Watch $.app.restarted for completion. The next executor starts when there is work.', empty, empty),
  '$.app.restarted': event('The APP completed a restart or its runner restarted.', 'The working APP publishes {} after its restart completes or its runner restarts. Read $.app.executors.get to check whether an executor is currently active.', empty),
  '$.app.executors': document('Inspect executor mode, pool limits, queue depth and failures.', 'Read get for a snapshot. A oneShot APP can use a pool, while a persistent APP reuses its executor. An APP can subscribe to its own failed event to recover from a persistent executor failure.'),
  '$.app.executors.get': method('Inspect active executors and queued work.', 'Returns mode, active executor count, queued item count and restarting. The limit is the configured pool size for oneShot and null for persistent. Restarting can cover an APP restart or a runner restart.', empty,
    object({mode: {enum: ['oneShot', 'persistent']}, active: count, limit: either(count, nil), queued: count, restarting: boolean})),
  '$.app.executors.failed': event('A persistent executor failed with recovery attempts remaining.', 'The controller addresses this empty event only to the APP itself. A matching manifest or personal subscription can enqueue it as work for a replacement executor. Inspect $.app.get for the recorded issue.', empty),
  '$.app.runnerConfiguration': document('Select a manifest variant and runner installation.', 'The APP retains its selected pair across changes to the file and installed runners.'),
  '$.app.runnerConfiguration.list': method('List compatible runner and variant pairs.', 'Read the available installations that accept each complete configuration template.',empty,object({pairs:array(pair)})),
  '$.app.runnerConfiguration.get': method('Read the selected variant and runner.', 'Returns null when the APP needs a choice.',empty,object({selected:either(pair,nil)})),
  '$.app.runnerConfiguration.set': method('Select an installed runner for a variant.', 'Choose one compatible pair returned by list.',pair,empty),
  '$.app.options': document('Configure package options for this APP.', 'Values belong to the APP. Secret values are masked.'),
  '$.app.options.get': method('Read declared options and local option state.', 'Each option reports declared, secret, required, set and invalid. Public options may include a value.',empty,object({options:dictionary})),
  '$.app.options.set': method('Set local option values.', 'Supply the values to update. Required fields may be filled separately.',object({values:dictionary}),empty),
  '$.app.options.unset': method('Remove local option values.', 'The current package default takes effect after removing a local value.',object({keys:array(string)}),empty),
  '$.app.manifest': document('Manage the saved source and applied APP configuration.', 'A source contains either an inline manifest or an absolute filename with optional overrides. The applied configuration determines advertised features, executor settings and manifest subscriptions. A live persistent executor can defer a validated change until it exits.'),
  '$.app.manifest.get': method('Read the saved manifest source with secrets masked.', 'Returns an object with manifest, or with file and optional override. Secret environment entries appear as {"secret":true}. For the fully resolved JSON currently in use, read getApplied.', empty, source),
  '$.app.manifest.getApplied': method('Read the effective JSON manifest with secrets masked.', 'Returns the manifest itself. For a file source this includes applied overrides and the resolved process cwd. Its content may differ from the newest valid source while a persistent executor is active.', empty, manifest),
  '$.app.manifest.set': method('Validate and replace the complete manifest source.', 'Supply {"source":{"file":"/workspace/jobs/manifest.json"}} or an inline source. Files must be readable by this APP. Overrides can set cwd, environment entries, executor options and subscriptions. An unchanged {"secret":true} marker reuses a previously saved secret for that key. Invalid or unreadable sources reject the call. Success can precede activation on a persistent worker.', object({source}), empty),
  '$.app.manifest.sourceChanged': event('The resolved manifest candidate changed.', 'Addressed only to the APP whose source changed. Read getApplied and $.app.get to inspect the applied configuration and pending-change flag. Repeated notifications can be coalesced while queued.', empty),
  '$.app.http': document('Assign a public HTTP name to this APP.', 'A unique label identifies the APP at the workspace proxy. Serving requests also requires a working APP, its http permit and an executor listening on the APP socket.'),
  '$.app.http.get': method('Read the public HTTP name.', 'Returns {"name":"my-app"} for an assigned route or {"name":null} when no route is assigned.', empty, object({name: either(httpName, nil)})),
  '$.app.http.set': method('Set or clear the public HTTP name.', 'Supply a unique lowercase DNS label using letters, digits and internal hyphens. For example, {"name":"my-app"}. Pass {"name":null} to release the name. A name already assigned to another APP is rejected.', object({name: either(httpName, nil)}), empty),
  '$.app.profile': document('Select the authorization profile used by this APP.', 'Use set to change the binding and $.app.get to inspect it. The selected PROFILE controls which APPs may use its credentials through $.profile.scope. A change can revoke active executor access.'),
  '$.app.profile.set': method('Assign an authorization profile or clear the binding.', 'Supply {"profile":"PROFILE_ID"} or {"profile":null}. The ID must identify an existing PROFILE. Execution using that profile requires a working PROFILE whose scope includes the APP.', object({profile: either(id, nil)}), empty),
};

const subscriptionList = object({subscriptions: personalRules});
const byId = object({ids: array(ruleId)});
const anchor = either(ruleId, {const: true});
const add = {...object({subscriptions: personalRules, before: anchor, after: anchor}, ['subscriptions']),
  dependentSchemas: {before: {properties: {after: false}}}};
export const subscriptions = {
  '$.subscriptions': document('Manage this APP’s ordered personal event subscriptions.', 'The controller checks manifest subscriptions first, followed by personal rules in order. Each personal rule has a unique id. Event permissions and target selectors still apply. Browser tab subscriptions are scoped to their WebSocket connection.'),
  '$.subscriptions.get': method('Read the current personal subscription rules in order.', 'Returns {"subscriptions":[...]}. Inspect $.app.manifest.getApplied for manifest subscriptions. A personal rule without an enabled field is active.', empty, subscriptionList),
  '$.subscriptions.set': method('Replace all personal subscriptions.', 'Supply {"subscriptions":[{"id":"startup","node":"~","events":"$.workspace.init"}]} or an empty list to clear personal rules. The controller validates the complete result, including unique IDs and the limit of 512 rules, before saving.', subscriptionList, empty),
  '$.subscriptions.add': method('Insert personal subscriptions in rule order.', 'Supply subscriptions and optionally one anchor. Use {"before":true} for the beginning, {"after":true} or no anchor for the end, or a rule ID for insertion before or after that rule. Unknown anchors and duplicate rule IDs reject the change.', add, empty),
  '$.subscriptions.remove': method('Remove the personal rules with the given IDs.', 'Supply {"ids":["startup"]}. Every ID must identify a current rule. A missing ID rejects the operation before the list changes.', byId, empty),
  '$.subscriptions.enable': method('Enable personal rules by ID.', 'Supply {"ids":["startup"]} to allow matching on the listed rules. A missing ID rejects the request. Re-enabling an active rule leaves the list unchanged.', byId, empty),
  '$.subscriptions.disable': method('Disable personal rules by ID.', 'Supply {"ids":["startup"]} to skip these rules while keeping their positions and settings. A missing ID rejects the request.', byId, empty),
  '$.subscriptions.changed': event('The personal subscription rules changed.', 'The APP publishes {} after saving a different personal rule list. Read $.subscriptions.get for its current ordered contents.', empty),
};
