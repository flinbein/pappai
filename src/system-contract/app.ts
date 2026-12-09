import {document, event, method} from './feature.ts';
import {array, boolean, count, either, empty, httpName, id, manifest, nil, object,
  manifestSchemaInput, manifestSchemaOutput, source, string} from './schema.ts';

const pair=object({configuration:id,runner:id});
const templateChoice={runner:id,template:id};
const dictionary={type:'object'};
export const executorSnapshot=object({
  active:count,
  slots:object({busy:count,limit:count}),
  queue:object({pending:count,limit:count},['pending']),
  restarting:boolean,
},['active']);
export const app = {
  '$.app': document('Inspect and configure application execution.', 'Read get for the selected authorization profile, pending manifest changes and the last issue. Use executors for live capacity, manifest for configuration, http for public routing and profile to select credentials. Start and stop via $.lifecycle.', '2'),
  '$.app.get': method('Read the selected and applied execution configuration.', 'Call with {}. A selected pair can differ from the applied pair while a change awaits an APP restart. manifestUpdateError explains a rejected update. Read $.lifecycle.get for status.', empty,
    object({profile:id,selected:either(pair,nil),applied:either(pair,nil),manifestChanged:boolean,
      manifestUpdateError:either(string,nil),lastIssue:either(string,nil)}, ['manifestChanged','lastIssue','manifestUpdateError']), '2'),
  '$.app.lastIssueChanged': event('The APP’s recorded last issue changed.', 'The APP publishes {} when the recorded issue changes, including while stopped. Read $.app.get for the current value. Starting the APP preserves its last issue.', empty),
  '$.app.forceStart': method('Start after an unconfirmed executor exit.', 'Use only after checking the previous executor. It may still be running. This method requires a separate permit and accepts {}. Normal starts use $.lifecycle.start. A runner or manifest failure can still prevent startup.', empty, empty),
  '$.app.restart': method('Restart execution and preserve queued work.', 'The APP must be working. The controller checks the manifest and retires a running persistent executor. A repeated request during restart succeeds. Watch $.app.restarted for completion. The next executor starts when there is work.', empty, empty),
  '$.app.restarted': event('The APP completed a restart or its runner restarted.', 'The working APP publishes {} after its restart completes or its runner restarts. Read $.app.executors.get to check whether an executor is currently active.', empty),
  '$.app.executors': document('Inspect the runner’s executor snapshot.', 'Read get for active executors, slot use and queued work. The runner owns execution and its limits.'),
  '$.app.executors.get': method('Inspect active executors and queued work.', 'The runner supplies a snapshot with an active executor count and may supply slots, queue and restart state. A null snapshot means no data is available. Read the method again to refresh the snapshot.', empty,
    object({snapshot:either(executorSnapshot,nil)})),
  '$.app.runnerConfiguration': document('Select a manifest variant and runner installation.', 'The APP retains its selected pair across changes to the file and installed runners.'),
  '$.app.runnerConfiguration.list': method('List compatible runner and variant pairs.', 'Read the available installations that accept each complete configuration template.',empty,object({pairs:array(pair)})),
  '$.app.runnerConfiguration.get': method('Read the selected variant and runner.', 'Returns null when the APP needs a choice.',empty,object({selected:either(pair,nil)})),
  '$.app.runnerConfiguration.set': method('Select an installed runner for a variant.', 'Choose one compatible pair returned by list.',pair,empty),
  '$.app.options': document('Configure package options for this APP.', 'Values belong to the APP. Secret values are masked.'),
  '$.app.options.get': method('Read declared options and local option state.', 'Each option reports declared, secret, required, set and invalid. Public options may include a value.',empty,object({options:dictionary})),
  '$.app.options.update': method('Apply option changes together.', 'Supply set and remove. Invalid updates leave all option values unchanged. Removing a value restores its manifest default.',object({set:dictionary,remove:array(id)}),empty),
  '$.app.manifest.template': document('Set up manifests using runner templates.', 'Open a runner form or an interactive setup terminal. Generating a form preview leaves the APP unchanged.'),
  '$.app.manifest.template.list': method('List available manifest templates.', 'Returns the templates exposed by installed, available runners.',empty,array(object({...templateChoice,name:string,type:{enum:['form','cli']},description:string}))),
  '$.app.manifest.template.createForm': method('Open a manifest template form.', 'Returns ordered elements, initial formData and its validation schema. Reading existing settings requires permission to read the manifest.',object(templateChoice),object({elements:array(dictionary),formData:dictionary,schema:dictionary})),
  '$.app.manifest.template.generate': method('Generate a manifest from form values.', 'Review the generated JSON and apply it using $.app.manifest.set.',object({...templateChoice,formData:dictionary}),manifest),
  '$.app.manifest.template.setup': {...method('Open an interactive manifest template.', 'Runs a setup terminal with the initiating user’s restrictions. Reading and applying settings require their respective permissions.',object(templateChoice),empty),terminal:true},
  '$.app.stderr': {...method('Read the live APP diagnostic stream.', 'Streams stderr from all executors and APP-scoped runner errors to stdout from the time of subscription. Permission to call this method can expose secrets printed by the application.',empty,empty),pipe:true},
  '$.app.options.set': method('Set local option values.', 'Supply the values to update. Required fields may be filled separately.',object({values:dictionary}),empty),
  '$.app.options.unset': method('Remove local option values.', 'The current package default takes effect after removing a local value.',object({keys:array(string)}),empty),
  '$.app.manifest': document('Manage the saved source and applied APP configuration.', 'Manage inline JSON or an absolute manifest filename. Use getSettingsSchema for the runner settings schema and getApplied to inspect live settings.'),
  '$.app.manifest.get': method('Read the saved manifest source with secrets masked.', 'Returns an inline manifest with optional template origins, or an absolute file source. For the fully resolved JSON currently in use, read getApplied. Pass resolve:true to read the complete resolved source, subject to the caller’s file permissions.', object({resolve:boolean},[]), source),
  '$.app.manifest.getApplied': method('Read the effective JSON manifest with secrets masked.', 'Returns the manifest itself. For a file source this includes applied overrides and the resolved process cwd. Its content may differ from the newest valid source while a persistent executor is active.', empty, manifest),
  '$.app.manifest.set': method('Validate and replace the complete manifest source.', 'Supply an inline configuration dictionary or an absolute manifest file readable by the APP. Call getSettingsSchema for a runner’s settings schema and $.app.options for saved values. Inline sources can include template origins keyed by configuration name. Use $.app.runnerConfiguration.list to list compatible pairs.', object({source}), empty),
  '$.app.manifest.getSettingsSchema': method('Read an installed runner’s settings schema.', 'Supply the installed runner name. Returns the JSON Schema for the settings field of one named configuration and authoring instructions. This method is available on newly created stopped APPs.',manifestSchemaInput,manifestSchemaOutput),
  '$.app.manifest.sourceChanged': event('The resolved manifest candidate changed.', 'Addressed only to the APP whose source changed. Read getApplied and $.app.get to inspect the applied configuration and pending-change flag. Repeated notifications can be coalesced while queued.', empty),
  '$.app.http': document('Assign a public HTTP name to this APP.', 'A unique label identifies the APP at the workspace proxy. Serving requests also requires a working APP, its http permit and an executor listening on the APP socket.'),
  '$.app.http.get': method('Read the public HTTP name.', 'Returns {"name":"my-app"} for an assigned route or {"name":null} when no route is assigned.', empty, object({name: either(httpName, nil)})),
  '$.app.http.set': method('Set or clear the public HTTP name.', 'Supply a unique lowercase DNS label using letters, digits and internal hyphens. For example, {"name":"my-app"}. Pass {"name":null} to release the name. A name already assigned to another APP is rejected.', object({name: either(httpName, nil)}), empty),
  '$.app.profile': document('Select the authorization profile used by this APP.', 'Use set to change the binding and $.app.get to inspect it. The selected PROFILE controls which APPs may use its credentials through $.profile.scope. A change can revoke active executor access.'),
  '$.app.profile.set': method('Assign an authorization profile or clear the binding.', 'Supply {"profile":"PROFILE_ID"} or {"profile":null}. The ID must identify an existing PROFILE. Execution using that profile requires a working PROFILE whose scope includes the APP.', object({profile: either(id, nil)}), empty),
};
