import {document, event, method} from './feature.ts';
import {array, boolean, either, empty, id, nil, nodeName, object,
  manifestSchemaInput, manifestSchemaOutput, runnerName, schemaValue, string} from './schema.ts';

const created = object({id});
const child = {name: nodeName};

export const workspace = {
  '$.workspace': document('Workspace startup.', 'Each node receives its own local $.node.init event. Use discover to inspect the current tree when connecting to a running workspace.'),
};

export const children = {
  '$.children': document('Create direct children of this workspace or team.', 'Call the appropriate create method on the parent. Each method requires its own permit on that parent and checks its arguments. A successful call returns the new ID. Subscribe to $.node.created on the children to observe creation.'),
  '$.children.createTeam': method('Create a working team under this parent.',
    'The team starts working with the default delegation rules. Configure its permissions after creation.',object(child),created),
  '$.children.createUser': method('Create a stopped user.', 'Supply a name and optionally a recovery email address. Configure permissions and start the user to allow sign-in.',object({...child,email:string},['name']),created),
  '$.children.createApp': method('Create a stopped APP.', 'To prepare a manifest before creation, call $.children.appManifestSchema on this parent. Configure the new APP with $.app.manifest.set and its permissions before starting it.',object(child),created),
  '$.children.appManifestSchema': method('Read a runner manifest schema before creating an APP.', 'Supply the installed runner name. Returns the same schema and authoring instructions as $.app.manifest.getSchema on an APP.',manifestSchemaInput,manifestSchemaOutput),
  '$.children.createProfile': method('Create a stopped profile.', 'Configure its scope and permissions after creation.',object(child),created),
  '$.children.move': method('Move a node within this structural branch.', 'Call on the common ancestor. A membership must move to a TEAM. Other supported nodes can move to a TEAM or the workspace. CLIENT nodes move with their owning USER.',object({source:id,target:id}),empty),
  '$.children.clone': method('Copy an APP, TEAM, PROFILE, USER or membership within this structural branch.', 'Call on the common ancestor and supply a target TEAM. Copied nodes with a lifecycle start stopped. A copied USER keeps its email and gets its own identity. The result identifies the copy root.',object({source:id,target:id}),created),
};

export const createMembership = {
  '$.children.createMembership': method('Create a stopped membership in this team.',
    'Supply a target and optionally a name. The target must be an APP, PROFILE, USER or TEAM. The default name comes from the target. Configure permissions and start the membership to offer a permission path to the target.',
    object({target:id,name:nodeName},['target']),created),
};

const registration = object({
  name: runnerName, entrypoint: either(string, nil), previousEntrypoint: either(string, nil),
  enabled: boolean, available: boolean, runConfigurationSchema:schemaValue, settingsSchema: schemaValue,
  source: object({type: {enum: ['git', 'npm']}, spec: string, ref: string}, ['type', 'spec']),
}, ['name', 'entrypoint', 'previousEntrypoint', 'enabled', 'available']);
const installation = object({name: runnerName});
export const runners = {
  '$.runners': document('Manage workspace runner registrations and hosts.', 'Call these methods on ~ as a workspace administrator with the corresponding method permit. Prepare the installation and its entrypoint before registering or switching releases. Hosts execute with controller authority. List installations to see which hosts are available.', '2'),
  '$.runners.list': method('List registered runners and their current availability.', 'Returns an array sorted by installation name. Enabled is the saved setting. Available indicates a ready host accepting work. A prepared release may also identify its source and the runner may publish a settings schema.', empty, array(registration)),
  '$.runners.add': method('Register an installation and start its host.', 'Supply a unique name and an absolute entrypoint inside its prepared installation directory. The controller waits for the new host to declare readiness before saving its registration. A bad entrypoint, duplicate name or failed startup rejects the call.', object({name: runnerName, entrypoint: id}), empty),
  '$.runners.enable': method('Enable an installed runner and start its host.', 'Supply the registered name. A ready host accepts work after the call completes. Enabling a host that is already running succeeds.', installation, empty),
  '$.runners.disable': method('Stop a runner host and disable automatic startup.', 'Supply the registered name. Disabling interrupts execution on this host and retains its registration for a later enable.', installation, empty),
  '$.runners.restart': method('Restart a runner, optionally activating a prepared entrypoint.', 'Supply the registered name. To switch releases, also supply an absolute entrypoint in that installation. When activation fails after switching an enabled host, the controller attempts to restore its previous host. Overlapping operations on the installation can fail.', object({name: runnerName, entrypoint: id}, ['name']), empty),
  '$.runners.delete': method('Remove a runner and its managed installation directory.', 'Supply the registered name. This stops the host, deletes its registration and removes its managed installation files. The built-in process runner cannot be removed.', installation, empty),
};
