import {session} from './session.mjs';

const [app, runner] = process.argv.slice(2);
if (!app || !runner) throw Error('Expected target APP and runner installation');
const api = session(app, runner);
// OpenTUI defaults to its glibc library on Linux. The installed image is Alpine.
process.env.OPENTUI_LIBC = 'musl';
delete process.env.OPENTUI_LIB_PATH;
const {createCliRenderer} = await import('@opentui/core');
const {show} = await import('./ui.mjs');
const renderer = await createCliRenderer({useMouse: true, exitOnCtrlC: true});
show(renderer, api);
