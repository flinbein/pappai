// Browser end-to-end checks of the controller and the panel (pappai-web) together.
//
//   node tests/browser-e2e.mjs        (npm run test:browser)
//
// Builds the panel (or takes PAPPAI_WEB_DIST) and the controller image, runs one container with its own configuration,
// a tiny SMTP sink for emailed links and headless Chrome with a virtual passkey authenticator, then walks through the
// panel's scenarios. Everything it starts is removed at the end. On a failure it saves screenshots and the console log
// of every open page and prints their paths.
//
// Environment: PAPPAI_WEB_REPO (the panel checkout, default ../pappai-web/.dev/worktrees/v2-ui next to this
// repository's main checkout), PAPPAI_WEB_DIST (a built panel; skips the build), PAPPAI_CHROME_BIN, PAPPAI_E2E_KEEP=1
// (keep the container and temporary files for inspection), PAPPAI_E2E_ONLY (comma-separated scenario names).
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN = `pappai-e2e-${randomBytes(4).toString('hex')}`;
const TMP = mkdtempSync(path.join(tmpdir(), 'pappai-e2e-'));
const ARTIFACTS = path.join(TMP, 'failures');
const KEEP = process.env.PAPPAI_E2E_KEEP === '1';
const ONLY = process.env.PAPPAI_E2E_ONLY ? new Set(process.env.PAPPAI_E2E_ONLY.split(',')) : null;
const TIMEOUT = 20_000;

const log = (...a) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- host tools ----

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {encoding: 'utf8', maxBuffer: 64 << 20, shell: false, ...opts});
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed (${r.status}): ${(r.stderr || r.stdout).trim().slice(-2000)}`);
  return r.stdout;
}
const docker = (...args) => run('docker', args);

// `pappai call` on the administrator socket: the owner acting as the workspace.
function pcall(node, method, input = {}) {
  const out = run('docker', ['exec', '-i', RUN, 'pappai', 'call', node, method, '@/dev/stdin'], {input: JSON.stringify(input)}).trim();
  return out ? JSON.parse(out) : null;
}
const sh = script => run('docker', ['exec', '-i', RUN, 'sh', '-s'], {input: script});
// Every node the workspace sees (`pappai discover` as the owner).
const discover = () => JSON.parse(run('docker', ['exec', RUN, 'pappai', 'discover'])).nodes;
const exists = node => { try { pcall(node, '$.node.get'); return true; } catch { return false; } };

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => resolve(port)); });
  });
}

function chromePath() {
  const found = [process.env.PAPPAI_CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium']
    .find(p => p && existsSync(p));
  if (!found) throw new Error('Chrome not found; set PAPPAI_CHROME_BIN');
  return found;
}

// ---- SMTP sink: EHLO without STARTTLS, AUTH PLAIN/LOGIN accepted, DATA captured ----

function decodeMail(raw) {
  const [head, ...rest] = raw.split(/\r?\n\r?\n/);
  let body = rest.join('\n\n');
  if (/content-transfer-encoding:\s*base64/i.test(head)) body = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  else if (/content-transfer-encoding:\s*quoted-printable/i.test(head))
    body = body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const to = /^to:\s*(.+)$/im.exec(head)?.[1]?.trim() ?? '';
  const subject = /^subject:\s*(.+)$/im.exec(head)?.[1]?.trim() ?? '';
  return {to, subject, body};
}

function smtpSink() {
  const mails = [];
  const waiters = [];
  const server = net.createServer(sock => {
    let buf = '', inData = false, data = [], auth = null, rcpt = [];
    const w = line => sock.write(`${line}\r\n`);
    w('220 pappai-e2e ESMTP');
    const handle = line => {
      if (inData) {
        if (line === '.') {
          inData = false;
          const mail = {...decodeMail(data.join('\r\n')), rcpt};
          data = [];
          mails.push(mail);
          for (const x of waiters.splice(0)) x();
          w('250 OK queued');
        } else data.push(line.startsWith('..') ? line.slice(1) : line);
        return;
      }
      if (auth === 'login-user') { auth = 'login-pass'; w('334 UGFzc3dvcmQ6'); return; }
      if (auth === 'login-pass' || auth === 'plain') { auth = null; w('235 2.7.0 Authentication successful'); return; }
      const verb = line.split(' ')[0].toUpperCase();
      if (verb === 'EHLO') sock.write('250-pappai-e2e\r\n250-AUTH PLAIN LOGIN\r\n250-8BITMIME\r\n250 SMTPUTF8\r\n');
      else if (verb === 'HELO') w('250 pappai-e2e');
      else if (verb === 'AUTH') {
        const [, mech, initial] = line.split(' ');
        if (/^login$/i.test(mech)) { auth = 'login-user'; w('334 VXNlcm5hbWU6'); }
        else if (/^plain$/i.test(mech) && initial) w('235 2.7.0 Authentication successful');
        else if (/^plain$/i.test(mech)) { auth = 'plain'; w('334 '); }
        else w('504 Unrecognized authentication type');
      } else if (verb === 'MAIL') { rcpt = []; w('250 OK'); }
      else if (verb === 'RCPT') { rcpt.push(/<([^>]*)>/.exec(line)?.[1] ?? ''); w('250 OK'); }
      else if (verb === 'DATA') { inData = true; w('354 End data with <CR><LF>.<CR><LF>'); }
      else if (verb === 'QUIT') { w('221 Bye'); sock.end(); }
      else w('250 OK');
    };
    sock.setEncoding('utf8');
    sock.on('data', chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 2); handle(line); }
    });
    sock.on('error', () => {});
  });
  return {
    server, mails,
    listen: () => new Promise(r => server.listen(0, '0.0.0.0', () => r(server.address().port))),
    // The newest link (enroll or email confirmation) sent to `to` after `since` mails were received.
    async link(to, since, timeout = 20_000) {
      const end = Date.now() + timeout;
      for (;;) {
        const m = mails.slice(since).reverse().find(x => x.rcpt.includes(to) || x.to.includes(to));
        const link = m && /https?:\/\/\S+?\/(?:enroll|confirm-email)\?token=[A-Za-z0-9_-]+/.exec(m.body)?.[0];
        if (link) return link;
        if (Date.now() > end) throw new Error(`No link arrived for ${to} (mails: ${mails.length})`);
        await new Promise(r => { waiters.push(r); setTimeout(r, 500); });
      }
    },
  };
}

// ---- the browser ----

const pages = new Set();
const consoleLogs = new Map();
let browser;

async function newPanel(name) {
  const context = await browser.newContext({acceptDownloads: true, viewport: {width: 1440, height: 900}});
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const {authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator', {options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true}});
  track(page, name);
  return {context, page, cdp, authenticatorId, name};
}

// Console output and dialogs of a page. Every native dialog is recorded, and dismissed unless page.acceptDialogs is set.
function track(page, name) {
  pages.add(page);
  const lines = [];
  consoleLogs.set(page, {name, lines});
  page.dialogs = [];
  page.on('console', m => lines.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => lines.push(`[pageerror] ${e.message}`));
  page.on('dialog', async d => { page.dialogs.push(`${d.type()}: ${d.message()}`); await (page.acceptDialogs ? d.accept() : d.dismiss()); });
  page.on('close', () => pages.delete(page));
  page.setDefaultTimeout(TIMEOUT);
}

async function saveFailure(label) {
  mkdirSync(ARTIFACTS, {recursive: true});
  const out = [];
  let i = 0;
  for (const page of pages) {
    const {name, lines} = consoleLogs.get(page) ?? {name: 'page', lines: []};
    const base = path.join(ARTIFACTS, `${label}-${name}-${i++}`.replace(/[^\w.-]+/g, '_'));
    try { await page.screenshot({path: `${base}.png`, fullPage: true, timeout: 5000}); out.push(`${base}.png`); } catch {}
    writeFileSync(`${base}.console.txt`, `${page.url()}\n${lines.join('\n')}\n`);
    out.push(`${base}.console.txt`);
  }
  // The debug console of each browser: the connections, calls and terminals of every tab and shared worker.
  const contexts = new Set([...pages].map(p => p.context()));
  for (const context of contexts) {
    const base = path.join(ARTIFACTS, `${label}-debug-console-${i++}`);
    try {
      const con = await context.newPage();
      await con.goto(`${ORIGIN}/console`, {timeout: 5000});
      await sleep(2000);
      writeFileSync(`${base}.txt`, await con.locator('body').innerText({timeout: 5000}));
      out.push(`${base}.txt`);
      await con.close();
    } catch {}
  }
  return out;
}

// ---- assertions ----

class Failure extends Error {}
function assert(cond, message) { if (!cond) throw new Failure(message); }
async function until(fn, message, timeout = TIMEOUT) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Failure(`${message}${last ? ` (${last.message})` : ''}`);
    await sleep(200);
  }
}
const seen = (locator, timeout = TIMEOUT) => locator.first().waitFor({state: 'visible', timeout});
const gone = (locator, timeout = TIMEOUT) => locator.first().waitFor({state: 'hidden', timeout});
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- panel helpers ----

let ORIGIN;
const smtp = smtpSink();

// Opens an emailed enroll link and creates a passkey there; the page then sends the person to sign in.
async function enrollFromLink(page, link) {
  assert(link.startsWith(`${ORIGIN}/enroll?token=`), `an enroll link on the panel origin: ${link}`);
  await page.goto(link);
  await seen(page.getByRole('heading', {name: 'Create a passkey'}));
  await page.getByRole('button', {name: 'Create passkey'}).click();
  await page.waitForURL(u => !u.pathname.startsWith('/enroll'), {timeout: TIMEOUT});
}

// A new person: ask for a link, open it from the mail and create a passkey, then sign in with that passkey.
async function signInWithLink(p, email) {
  const {page} = p;
  await page.goto(ORIGIN);
  await seen(page.getByRole('heading', {name: 'Sign in to your workspace'}));
  await page.getByText('Email me a sign-in link').click();
  await page.getByLabel('Email address').fill(email);
  const since = smtp.mails.length;
  await page.getByRole('button', {name: 'Send link'}).click();
  await seen(page.getByText('If an account uses this address, a sign-in link is on its way.'), 60_000);
  await enrollFromLink(page, await smtp.link(email, since));
  await seen(page.getByRole('heading', {name: 'Sign in to your workspace'}));
  await page.getByRole('button', {name: 'Sign in with a passkey'}).click();
}

const ready = page => seen(page.locator('#nodes'));
const chooser = page => page.locator('.identity-chooser');
const choice = (page, name) => chooser(page).locator('.identity-choice', {has: page.locator('.identity-name', {hasText: new RegExp(`^${escapeRe(name)}$`)})});
// The account menu at the bottom left.
const accountMenu = page => page.locator('.account-menu');
async function openMenu(page) {
  await page.bringToFront();
  if (!(await accountMenu(page).evaluate(d => d.open))) await accountMenu(page).locator('summary').click();
  await seen(accountMenu(page).locator('.account-items'));
}
async function closeMenu(page) {
  if (await accountMenu(page).evaluate(d => d.open)) await accountMenu(page).locator('summary').click();
}
const option = (page, name) => accountMenu(page).locator('.identity-option', {has: page.locator('.identity-name', {hasText: new RegExp(`^${escapeRe(name)}$`)})});
const identityLabel = async page => (await accountMenu(page).locator('summary strong').textContent()).trim();
async function chooseIdentity(page, name) {
  await page.bringToFront();
  await openMenu(page);
  await option(page, name).click();
  await until(async () => (await identityLabel(page)) === name, `identity ${name} chosen`);
  await ready(page);
}
// After a sign-in: pick a USER when the tab asks.
async function enterAs(page, name) {
  await page.bringToFront();
  await seen(page.locator('#nodes, .identity-chooser'));
  if (await chooser(page).isVisible()) await choice(page, name).click();
  await ready(page);
  await until(async () => (await identityLabel(page)) === name, `the tab acts as ${name}`);
}

// A tab in the background gets no animation frames in headless Chrome, and Playwright waits for them before it acts:
// the page a scenario works in is brought to the front.
async function go(page, where) {
  await page.bringToFront();
  await page.goto(ORIGIN + where);
  await ready(page);
}
const nodeId = page => decodeURIComponent(new URL(page.url()).pathname.split('/')[2] ?? '');
const heading = page => page.locator('#node-name');
const treeRow = (page, id) => page.locator(`#nodes .tree-row:has(> .tree-node[data-node="${id}"])`).first();
async function treeMenu(page, id) {
  await page.bringToFront();
  await page.locator('#nav-workspace').click();
  await treeRow(page, id).locator('.tree-node').click({button: 'right'});
  const menu = page.locator('#node-tree-menu');
  await seen(menu);
  return menu;
}
const menuItem = (menu, label) => menu.getByRole('menuitem', {name: label, exact: true});
const dialog = page => page.locator('#node-tree-dialog');
const editor = page => page.locator('.action-column .setting-editor');
const saveSetting = async page => { await editor(page).locator('.setting-actions').getByRole('button', {name: 'Save'}).click(); };
const settingSays = (page, text) => seen(editor(page).locator('.setting-message', {hasText: text}));

// Replaces the text of a Monaco editor (the desktop JSON editor) by pasting it: typed text would be auto-indented and
// auto-closed.
async function setMonaco(page, scope, text) {
  const host = scope.locator('.json-editor');
  await seen(host);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin: ORIGIN});
  await page.evaluate(t => navigator.clipboard.writeText(t), text);
  await host.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Control+V');
  await sleep(300);
}

// ---- state shared by the scenarios ----

const S = {};
const results = [];

// A scenario runs only when the scenarios it needs passed (the state they leave behind is its starting point).
async function scenario(name, fn, needs = []) {
  if (ONLY && !ONLY.has(name)) { results.push({name, status: 'skipped'}); return; }
  const missing = needs.filter(n => results.find(r => r.name === n)?.status !== 'pass');
  if (missing.length) { results.push({name, status: 'blocked', error: new Error(`needs ${missing.join(', ')}`)}); log(`BLOCKED ${name}`); return; }
  const t0 = Date.now();
  log(`--- ${name}`);
  try {
    let timer;
    // A scenario that hangs (a lost event, a missing element) fails instead of stopping the run.
    await Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Failure('The scenario took longer than 5 minutes')), 5 * 60_000); })])
      .finally(() => clearTimeout(timer));
    results.push({name, status: 'pass', ms: Date.now() - t0});
    log(`PASS ${name}`);
  } catch (e) {
    const files = await saveFailure(name).catch(() => []);
    results.push({name, status: 'fail', ms: Date.now() - t0, error: e, files});
    log(`FAIL ${name}: ${e.stack ?? e.message}`);
    for (const f of files) log(`  saved ${f}`);
  }
}

// ---- setup ----

async function setup() {
  const webRepo = process.env.PAPPAI_WEB_REPO ?? path.resolve(ROOT, '..', '..', '..', '..', 'pappai-web', '.dev', 'worktrees', 'v2-ui');
  let dist = process.env.PAPPAI_WEB_DIST;
  if (!dist) {
    log(`building the panel in ${webRepo}`);
    run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {cwd: webRepo, shell: process.platform === 'win32'});
    dist = path.join(webRepo, 'dist');
  }
  assert(existsSync(path.join(dist, 'index.html')), `No index.html in ${dist}`);

  log('building the controller image');
  docker('build', '-q', '-t', RUN, ROOT);

  const smtpPort = await smtp.listen();
  const port = await freePort();
  ORIGIN = `http://localhost:${port}`;
  S.port = port;
  const config = {
    origin: ORIGIN,
    listen: {host: '0.0.0.0', port: 8080},
    paths: {web: '/opt/pappai-web'},
    smtp: {host: 'host.docker.internal', port: smtpPort, user: 'e2e', password: 'e2e', from: 'pappai <pappai@e2e.test>'},
    limits: {memory: 1024 ** 3, cpu: 2, processes: 512},
    apps: {host: `pappai-app-{id}.localhost:${port}`},
  };
  const configFile = path.join(TMP, 'pappai.json');
  writeFileSync(configFile, JSON.stringify(config, null, 2));
  docker('run', '-d', '--name', RUN, '-p', `127.0.0.1:${port}:8080`, '--add-host', 'host.docker.internal:host-gateway',
    '--cap-add', 'SYS_ADMIN', '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined', '--security-opt', 'systempaths=unconfined', '--cgroupns=private',
    '-v', `${configFile}:/run/secrets/pappai:ro`, '-v', `${path.resolve(dist)}:/opt/pappai-web:ro`, RUN);
  await until(async () => (await fetch(`${ORIGIN}/api/auth/session`, {signal: AbortSignal.timeout(2000)})).status === 401,
    'the controller answers', 60_000).catch(e => { throw new Error(`${e.message}\n${docker('logs', '--tail', '40', RUN)}`); });
  await until(() => fetch(ORIGIN).then(r => r.ok), 'the panel is served', 10_000);

  // The first owner and its USERs, through the administrator socket (docs/deploy.md, "First owner").
  S.aliceEmail = 'alice@e2e.test';
  S.bobEmail = 'bob@e2e.test';
  S.aliceAccount = pcall('~', '$.accounts.create', {email: S.aliceEmail, owner: true}).id;
  const full = {permissions: null, files: {open: [{action: 'open'}]}};
  S.alice = pcall('~/+', '$.new.user', {name: 'Alice', account: S.aliceAccount, ...full}).id;
  S.aliceOps = pcall('~/+', '$.new.user', {name: 'Alice ops', account: S.aliceAccount, ...full}).id;
  log(`controller at ${ORIGIN}, SMTP sink on ${smtpPort}, temporary files in ${TMP}`);

  browser = await chromium.launch({executablePath: chromePath(), headless: true});
}

async function cleanup() {
  await browser?.close().catch(() => {});
  smtp.server.close();
  if (KEEP) { log(`kept container ${RUN} and ${TMP}`); return; }
  spawnSync('docker', ['rm', '-f', RUN], {encoding: 'utf8'});
  spawnSync('docker', ['rmi', '-f', RUN], {encoding: 'utf8'});
  const failed = results.some(r => r.status === 'fail');
  // Failure artifacts stay; everything else in the temporary directory goes.
  if (!failed) rmSync(TMP, {recursive: true, force: true});
  else for (const f of ['pappai.json', 'upload']) rmSync(path.join(TMP, f), {recursive: true, force: true});
}

// ---- scenarios ----

async function signInAndPasskeys() {
  const A = S.A = await newPanel('alice');
  const {page} = A;
  await signInWithLink(A, S.aliceEmail);
  // Two USERs: the tab asks which one to act as.
  await seen(chooser(page).getByRole('heading', {name: 'Act as'}));
  await choice(page, 'Alice').click();
  await ready(page);
  assert(await identityLabel(page) === 'Alice', 'the tab acts as Alice');

  // The account page: the passkey from the first sign-in, removed (confirmed with that passkey); adding one then goes
  // through an emailed link.
  await go(page, `/nodes/${S.alice}/account`);
  const account = page.locator('.account-page');
  await seen(account.getByRole('heading', {name: 'Your account'}));
  const keys = account.locator('table').first().locator('tbody tr');
  await until(async () => (await keys.count()) === 1, 'one passkey after the first sign-in');
  await keys.first().getByRole('button', {name: /^Remove /}).click();
  await seen(account.getByText(/^Removed /));
  await until(async () => (await keys.count()) === 0, 'the passkey is removed');
  await A.cdp.send('WebAuthn.clearCredentials', {authenticatorId: A.authenticatorId});
  const since = smtp.mails.length;
  await account.getByRole('button', {name: 'Add a passkey'}).click();
  await seen(account.getByText(`A link to create a passkey was sent to ${S.aliceEmail}.`));
  // The link opens in the same browser, still signed in; the enroll page works with or without a session.
  await enrollFromLink(page, await smtp.link(S.aliceEmail, since));
  await go(page, `/nodes/${S.alice}/account`);
  await until(async () => (await keys.count()) === 1, 'the new passkey is listed');

  // Sign out, then sign in with a passkey: the tab keeps its identity.
  await openMenu(page);
  await page.locator('#logout').click();
  await seen(page.getByRole('heading', {name: 'Sign in to your workspace'}));
  await page.getByRole('button', {name: 'Sign in with a passkey'}).click();
  await enterAs(page, 'Alice');
}

async function twoTabs() {
  const {page, context} = S.A;
  // Identity per tab: a second tab starts with the last identity of this browser and keeps its own choice.
  const second = S.opsTab = await context.newPage();
  track(second, 'alice-tab2');
  await second.goto(ORIGIN);
  await ready(second);
  assert(await identityLabel(second) === 'Alice', 'a new tab starts with the last identity');
  await chooseIdentity(second, 'Alice ops');
  await page.reload();
  await ready(page);
  assert(await identityLabel(page) === 'Alice', 'the first tab keeps its identity after the other tab switched');
  await second.reload();
  await ready(second);
  assert(await identityLabel(second) === 'Alice ops', 'the second tab keeps its own identity');
  // The menu marks the current identity.
  await openMenu(second);
  assert(await option(second, 'Alice ops').getAttribute('aria-pressed') === 'true', 'the menu marks Alice ops as current');
  await closeMenu(second);
}

async function ownerElevation() {
  const {page} = S.A;
  await openMenu(page);
  await accountMenu(page).getByRole('button', {name: 'Act as owner…'}).click();
  await seen(page.locator('.account-menu[data-identity="owner"]'));
  const time = page.locator('.account-menu .owner-time');
  const text = (await time.textContent()).trim();
  assert(/^Owner · 1[45]:\d\d$/.test(text), `the owner identity shows the time left: ${text}`);
  await until(async () => (await time.textContent()).trim() !== text, 'the countdown runs', 5000);
  const [r, g, b] = (await time.evaluate(e => getComputedStyle(e).color)).match(/\d+/g).map(Number);
  assert(r > g + 80 && r > b + 80, `the owner identity is red: rgb(${r}, ${g}, ${b})`);
  // The owner's connection works: the accounts page lists the accounts.
  await openMenu(page);
  await page.locator('#nav-accounts').click();
  await seen(page.locator('.accounts-table').getByText(S.aliceEmail));
  const refused = consoleLogs.get(page).lines.filter(l => /WebSocket connection .* failed/.test(l));
  assert(!refused.length, `the owner socket was refused: ${refused.join('; ')}`);
  // Back to the usual identity.
  await chooseIdentity(page, 'Alice');
  await seen(page.locator('.account-menu[data-identity="user"]'));
}

async function treeAndCreate() {
  const {page} = S.A;
  await go(page, '/');
  // The context menu of the workspace.
  let menu = await treeMenu(page, '~');
  for (const label of ['New team', 'New app', 'New user']) await until(() => menuItem(menu, label).isEnabled(), `${label} is enabled for Alice`);
  await menuItem(menu, 'New team').click();

  // A TEAM with Local administration: its home directory is created first, then the node with a home key.
  const d = dialog(page);
  await seen(d.getByRole('heading', {name: 'New team in Workspace'}));
  await d.getByLabel('Name').fill('Research Lab');
  await d.getByLabel('Template').selectOption('localAdmin');
  const home = d.getByLabel('Parent directory of the home directory');
  await until(async () => (await home.inputValue()) === '/workspace', 'the home parent defaults to HOME');
  await d.getByRole('button', {name: 'Create'}).click();
  await seen(heading(page).filter({hasText: 'Research Lab'}));
  S.research = nodeId(page);
  const files = pcall(S.research, '$.files.get').files;
  assert(files.keys?.home?.path === '/research-lab' && files.keys.home.origin === '..' && files.keys.home.access === 'RW', `the home key: ${JSON.stringify(files)}`);
  const env = pcall(S.research, '$.env.state').vars;
  assert(env.HOME === '/workspace/research-lab', `HOME of the team: ${env.HOME}`);
  assert(sh('test -d /workspace/research-lab && echo yes').trim() === 'yes', 'the home directory exists');

  // A TEAM with Full access.
  menu = await treeMenu(page, '~');
  await menuItem(menu, 'New team').click();
  await d.getByLabel('Name').fill('Guests');
  await d.getByRole('button', {name: 'Create'}).click();
  await seen(heading(page).filter({hasText: 'Guests'}));
  S.guests = nodeId(page);
  assert(pcall(S.guests, '$.permissions.get').permissions === null, 'Full access leaves the team unrestricted');

  // An APP (Isolated) in the team: it starts unconfigured.
  menu = await treeMenu(page, S.research);
  await menuItem(menu, 'New app').click();
  await seen(d.getByRole('heading', {name: 'New app in Research Lab'}));
  await d.getByLabel('Name').fill('Greeter');
  await d.getByLabel('Template').selectOption('isolated');
  await d.getByRole('button', {name: 'Create'}).click();
  await seen(heading(page).filter({hasText: 'Greeter'}));
  S.app = nodeId(page);
  assert(JSON.stringify(pcall(S.app, '$.permissions.get').permissions) === '[]', 'Isolated grants nothing');
  assert(pcall(S.app, '$.lifecycle.get').status === 'unconfigured', 'a new APP is unconfigured');

  // A USER for a new email: the dialog creates the account when asked to.
  menu = await treeMenu(page, S.research);
  await menuItem(menu, 'New user').click();
  await d.getByLabel('Name').fill('Bob');
  await d.getByLabel('Template').selectOption('full');
  await d.getByLabel('Account (ID or email)').fill(S.bobEmail);
  await d.getByRole('button', {name: 'Create'}).click();
  await seen(d.getByRole('alert').filter({hasText: 'Tick "Create an account for this email"'}));
  await d.getByLabel('Create an account for this email').check();
  await d.getByRole('button', {name: 'Create'}).click();
  await seen(heading(page).filter({hasText: 'Bob'}));
  S.bob = nodeId(page);
  S.bobAccount = pcall(S.bob, '$.node.get').account;
  assert(pcall('~', '$.accounts.get', {account: S.bobAccount}).email === S.bobEmail, 'Bob has a new account');

  // Bob signs in in a second browser context: his only USER is chosen without asking.
  const B = S.B = await newPanel('bob');
  await signInWithLink(B, S.bobEmail);
  await ready(B.page);
  assert(await identityLabel(B.page) === 'Bob', 'Bob acts as his only USER');
}

async function noRightPopup() {
  const {page} = S.B;
  // A dialog opened while Bob could create in the team; his right goes away before he submits it.
  let menu = await treeMenu(page, S.research);
  await until(() => menuItem(menu, 'New app').isEnabled(), 'Bob may create in the team');
  await menuItem(menu, 'New app').click();
  const d = dialog(page);
  await d.getByLabel('Name').fill('Not allowed');
  pcall(S.bob, '$.permissions.set', {permissions: []});
  await d.getByRole('button', {name: 'Create'}).click();
  await until(async () => ((await d.getByRole('alert').textContent()) ?? '').trim().length > 0, 'the refused creation shows an error');
  const text = await d.getByRole('alert').textContent();
  assert(/not allowed|permission|forbidden/i.test(text), `the error names the missing right: ${text}`);
  assert(!discover().some(n => n.name === 'Not allowed'), 'nothing was created');
  await d.getByRole('button', {name: 'Cancel'}).click();
  pcall(S.bob, '$.permissions.set', {permissions: null});
  // Without the right on the workspace, its creation items are disabled.
  await page.keyboard.press('Escape');
  menu = await treeMenu(page, '~');
  await until(async () => !(await menuItem(menu, 'New team').isEnabled()), 'New team on the workspace is disabled for Bob');
  await page.keyboard.press('Escape');
}

async function accessScenario() {
  const {page} = S.A;
  await go(page, `/nodes/${S.guests}/permissions`);
  const ed = editor(page);
  await seen(ed.getByText('No restrictions at this level.'));
  await ed.getByRole('button', {name: 'Add rules'}).click();
  // The rules as JSON, then the same rules in the generated form.
  await ed.getByRole('group', {name: 'Permission rules editing mode'}).getByRole('button', {name: 'JSON'}).click();
  await ed.getByLabel('Permission rules', {exact: true}).fill(JSON.stringify([{node: './**', methods: true, events: true, discover: true}]));
  await ed.getByRole('group', {name: 'Permission rules editing mode'}).getByRole('button', {name: 'Form'}).click();
  await seen(ed.locator('summary', {hasText: 'Item 1'}));
  await saveSetting(page);
  await settingSays(page, 'Saved.');
  assert(pcall(S.guests, '$.permissions.get').permissions?.[0]?.node === './**', 'the rules were saved');

  // A change made elsewhere while editing: saving is refused, Reload shows the current value.
  await ed.getByRole('button', {name: 'No restrictions'}).click();
  await seen(ed.getByText('No restrictions at this level.'));
  pcall(S.guests, '$.permissions.set', {permissions: [{node: './**', methods: true}]});
  await seen(ed.locator('.setting-stale', {hasText: 'Changed elsewhere. Reload to see the current value.'}));
  await saveSetting(page);
  await sleep(500);
  assert(pcall(S.guests, '$.permissions.get').permissions?.length === 1, 'the stale save was refused');
  await seen(ed.locator('.setting-stale'));
  await ed.locator('.setting-stale').getByRole('button', {name: 'Reload'}).click();
  await gone(ed.locator('.setting-stale'));
  await ed.getByRole('group', {name: 'Permission rules editing mode'}).getByRole('button', {name: 'JSON'}).click();
  await until(async () => JSON.parse(await ed.getByLabel('Permission rules', {exact: true}).inputValue())[0]?.methods === true, 'reload shows the current rules');
  pcall(S.guests, '$.permissions.set', {permissions: null});
}

async function filesSettings() {
  const {page} = S.A;
  // A rule for a key the team does not receive: the form lists it as not received, with a warning.
  const current = pcall(S.research, '$.files.get');
  pcall(S.research, '$.files.set', {files: {...current.files, open: [{origin: '~', key: 'archive', action: 'open'}]}, baseVersion: current.version});
  await go(page, `/nodes/${S.research}/files`);
  const ed = editor(page);
  await seen(ed.getByRole('heading', {name: 'Own keys'}));
  const homeRow = ed.locator('tr', {has: page.locator('strong', {hasText: /^home$/})});
  await seen(homeRow.getByText('/research-lab'));
  await seen(ed.locator('.setting-warnings li').filter({hasText: 'archive'}));
  await seen(ed.locator('tr[data-missing]', {hasText: 'archive'}));
  // Remove the rule in the form and give every other received key read-only access.
  await ed.getByRole('button', {name: 'Remove the rule for archive'}).click();
  await ed.getByLabel('Default access').selectOption('open-r');
  await saveSetting(page);
  await settingSays(page, 'Saved.');
  await gone(ed.locator('.setting-warnings'));
  const saved = pcall(S.research, '$.files.get').files;
  assert(!JSON.stringify(saved.open).includes('archive') && JSON.stringify(saved.open).includes('open-r'), `the files rules: ${JSON.stringify(saved.open)}`);
  // Access: the home directory is writable, and a selected path says where its access comes from.
  await ed.getByRole('tab', {name: 'Access'}).click();
  const row = ed.locator('tr', {has: page.locator('code', {hasText: /^\/workspace\/research-lab$/})});
  await seen(row);
  assert((await row.locator('td').nth(1).textContent()).trim() === 'RW', 'the home directory is RW');
  await row.click();
  await seen(ed.locator('.setting-status-line', {hasText: 'from key home'}));
}

async function environmentScenario() {
  const {page} = S.A;
  await go(page, `/nodes/${S.research}/environment`);
  const ed = editor(page);
  await ed.getByLabel('New variable name').fill('GREETING');
  await ed.getByRole('button', {name: 'Add variable'}).click();
  await ed.getByLabel('Value of GREETING').fill('hello from e2e');
  await saveSetting(page);
  await settingSays(page, 'Saved.');
  assert(pcall(S.research, '$.env.state').vars.GREETING === 'hello from e2e', 'the variable is effective');
  // HOME comes from the home key and is inherited by the team's nodes.
  assert(pcall(S.app, '$.env.state').vars.GREETING === 'hello from e2e', 'the APP inherits the variable');
}

async function limitsScenario() {
  const {page} = S.A;
  await go(page, `/nodes/${S.research}/limits`);
  const ed = editor(page);
  await ed.locator('#limit-Memory').fill('10.45');
  await ed.getByLabel('Memory unit').selectOption('MiB');
  await ed.locator('#limit-processes').fill('128');
  await saveSetting(page);
  await settingSays(page, 'Saved.');
  const limits = pcall(S.research, '$.limits.get').limits;
  assert(limits.memory === Math.round(10.45 * 1024 * 1024) && limits.processes === 128, `the limits were saved: ${JSON.stringify(limits)}`);
  await page.reload();
  await seen(ed.locator('#limit-Memory'));
  await until(async () => (await ed.locator('#limit-Memory').inputValue()) === '10.45' && (await ed.getByLabel('Memory unit').inputValue()) === 'MiB',
    'the stored size shows as 10.45 MiB');
  // An invalid value is refused in the form.
  await ed.locator('#limit-cpu').fill('-1');
  await seen(ed.locator('.limit-row [role="alert"]'));
  await ed.locator('.setting-actions').getByRole('button', {name: 'Discard'}).click();
  // Too little memory for the handlers of later scenarios.
  pcall(S.research, '$.limits.set', {limits: {}, baseVersion: pcall(S.research, '$.limits.get').version});
}

async function membersScenario() {
  const {page} = S.A;
  await go(page, `/nodes/${S.guests}/members`);
  const ed = editor(page);
  await ed.getByLabel('Find a node').fill('Bo');
  await ed.locator('.member-suggestions button', {hasText: /^Bob /}).click();
  await seen(ed.locator('table').getByText('Bob', {exact: true}));
  assert(pcall(S.guests, '$.members.get').members.includes(S.bob), 'Bob is a member');
  // An unknown ID is refused.
  await ed.getByLabel('Find a node').fill('00000000-0000-4000-8000-000000000000');
  await ed.getByRole('button', {name: 'Add member'}).click();
  await until(async () => ((await ed.locator('> p[role="status"]').textContent()) ?? '').length > 0, 'an unknown member is refused');
  // Bob's memberships list the team.
  await go(page, `/nodes/${S.bob}/memberships`);
  await seen(page.locator('.action-column').getByText('Guests', {exact: true}));
}

const HTTP_SERVER = String.raw`
import http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'<!doctype html><title>Greeter</title><h1>Hello from the Greeter app</h1>'
        self.send_response(200)
        self.send_header('content-type', 'text/html; charset=utf-8')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def address_string(self):
        return 'app'
class S(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
S('/run/pappai/http.sock', H).serve_forever()
`;

async function appScenario() {
  const {page} = S.A;
  await go(page, `/nodes/${S.app}/app`);
  const ed = editor(page);
  await seen(ed.getByText('not configured').or(ed.getByText('unconfigured')));
  const manifest = {
    handlers: {
      greet: {run: {command: '/bin/sh', args: ['-c', 'printf "Hello, %s" "$1"', 'sh', '{{input.name}}'], stdout: 'text'}},
      read: {run: {command: '/bin/sh', args: ['-c', 'pappai --as "$1" files read "$2"', 'sh', '{{call.lent}}', '{{input.path}}'], stdout: 'text'}},
      web: {run: {command: '/usr/bin/python3', args: ['-c', HTTP_SERVER]}, persistent: true, autorun: true, http: true},
    },
    features: {
      'hello.greet': {type: 'method', handler: 'greet', description: 'Greet someone.',
        schema: {input: {type: 'object', required: ['name'], properties: {name: {type: 'string', default: 'e2e'}}}}},
      'hello.read': {type: 'method', handler: 'read', lease: 'Read access to the file.', description: 'Read a file.',
        schema: {input: {type: 'object', required: ['path'], properties: {path: {type: 'string'}}}}},
    },
  };
  await ed.getByRole('group', {name: 'Manifest editing mode'}).getByRole('button', {name: 'JSON'}).click();
  await setMonaco(page, ed, JSON.stringify(manifest, null, 2));
  await saveSetting(page);
  await settingSays(page, 'Saved.');
  assert(pcall(S.app, '$.app.manifest.get').manifest?.features?.['hello.greet'], 'the manifest was saved');
  const facts = ed.locator('.lease-facts');
  await seen(facts.getByText('stopped'));
  await ed.getByRole('button', {name: 'Start', exact: true}).click();
  await seen(facts.getByText('running'));

  // The method's form starts from the schema; a call shows the result.
  await go(page, `/nodes/${S.app}/features/hello.greet`);
  const form = page.locator('#method-call');
  const name = form.getByLabel('name', {exact: true});
  await until(async () => (await name.inputValue()) === 'e2e', 'the input starts from the schema default');
  await name.fill('Ann');
  await form.getByRole('button', {name: 'Call method'}).click();
  await seen(page.locator('#method-result', {hasText: '"Hello, Ann"'}));
  assert(await form.locator('.file-access').count() === 0, 'a method that takes no lease offers no File access');

  // A method that takes one says what it expects; the path given to it is lent for the call.
  sh('printf "lent text" > /workspace/e2e-lend.txt');
  await go(page, `/nodes/${S.app}/features/hello.read`);
  await form.getByLabel('path', {exact: true}).fill('/workspace/e2e-lend.txt');
  await form.locator('.file-access summary').click();
  await seen(form.getByText('Read access to the file.', {exact: true}));
  await form.locator('.file-access-suggestions').getByRole('button', {name: 'read', exact: true}).click();
  await form.getByRole('button', {name: 'Call method'}).click();
  await seen(page.locator('#method-result', {hasText: '"lent text"'}));

  // All permissions for one call: without the File access rows, after a question that says who gets them.
  await go(page, `/nodes/${S.app}/features/hello.greet`);
  await seen(form.getByRole('button', {name: 'Call method'}));
  assert(await form.getByRole('button', {name: 'Call with your permissions'}).count() === 0, 'a method that takes no lease has one button');
  await go(page, `/nodes/${S.app}/features/hello.read`);
  await form.getByLabel('path', {exact: true}).fill('/workspace/e2e-lend.txt');
  const lendAll = form.getByRole('button', {name: 'Call with your permissions'}), ask = page.locator('#lend-all');
  await lendAll.click();
  await seen(ask.getByText(/While this call runs, “.+” can read and change your files, run programs and manage pappai as you\./));
  assert(await ask.getByRole('button', {name: 'Cancel'}).evaluate(b => b === document.activeElement), 'Cancel has the focus');
  await page.keyboard.press('Escape');
  await gone(ask);
  assert(!(await page.locator('#method-result').innerText()).includes('lent text'), 'a refusal calls nothing');
  await lendAll.click();
  await ask.getByRole('button', {name: 'Continue'}).click();
  await seen(page.locator('#method-result', {hasText: '"lent text"'}));

  // HTTP: the http permit publishes it on its own host.
  await go(page, `/nodes/${S.app}/app`);
  await seen(ed.getByText('Not published.'));
  await go(page, `/nodes/${S.app}/permissions`);
  await ed.getByRole('group', {name: 'Permission rules editing mode'}).getByRole('button', {name: 'JSON'}).click();
  await ed.getByLabel('Permission rules', {exact: true}).fill('[{"http": true}]');
  await saveSetting(page);
  await settingSays(page, 'Saved.');
  await go(page, `/nodes/${S.app}/app`);
  const link = ed.getByRole('link', {name: /pappai-app-/});
  await seen(link);
  const url = await link.getAttribute('href');
  assert(url === `http://pappai-app-${S.app}.localhost:${S.port}/`, `the public address: ${url}`);
  const site = await S.A.context.newPage();
  track(site, 'app-site');
  // The handler has been running since the APP started: its site answers the first request.
  const first = await site.goto(url);
  assert(first.status() === 200, `the APP's site answers the first request: ${first.status()}`);
  await seen(site.getByRole('heading', {name: 'Hello from the Greeter app'}));
  await site.close();
}

async function featuresScenario() {
  const {page} = S.A;
  // An APP with a document, a read-only method and a method with an input schema.
  S.docs = pcall(`${S.research}/+`, '$.new.app', {name: 'Deployer', permissions: []}).id;
  pcall(S.docs, '$.app.configure', {baseVersion: 0, manifest: {
    handlers: {status: {run: {command: '/bin/echo', args: ['{"state":"idle"}'], stdout: 'json'}},
      run: {run: {command: '/bin/sh', args: ['-c', 'printf "{\\"started\\":\\"%s\\"}" "$1"', 'sh', '{{input.service}}'], stdout: 'json'}}},
    features: {
      deploy: {type: 'document', version: '2', description: 'Deploy services.', doc: '# Deployments\n\nStart one with **deploy.run**.\n'},
      'deploy.run': {type: 'method', version: '2', handler: 'run', description: 'Start a deployment.',
        schema: {input: {type: 'object', properties: {service: {type: 'string'}}, required: ['service']}}},
      'deploy.status': {type: 'method', handler: 'status', readOnly: true, description: 'Read the current state.'},
    }}});
  pcall(S.docs, '$.lifecycle.start');
  await go(page, `/nodes/${S.docs}`);
  await seen(heading(page).filter({hasText: 'Deployer'}));
  await page.locator('#lifecycle-restart').click();
  await seen(page.locator('.overview-lifecycle[data-state=running]'));
  assert(pcall(S.docs, '$.lifecycle.get').status === 'running', 'the APP runs after a restart');
  await page.locator('#feature-title').click();
  const tree = page.locator('#feature-tree');
  const link = short => tree.locator('a', {has: page.locator('code', {hasText: new RegExp(`^${escapeRe(short)}$`)})});
  await seen(link('deploy'));
  await seen(link('$.node'));
  // The document with its version, and the read-only method marked.
  assert((await link('deploy').locator('.feature-version').textContent()).trim() === 'v2', 'the document shows its version');
  await tree.getByRole('button', {name: 'Expand deploy'}).click();
  await seen(link('status').locator('.feature-readonly', {hasText: 'readonly'}));
  await link('deploy').click();
  await seen(page.locator('#feature-doc').getByRole('heading', {name: 'Deployments'}));
  await link('status').click();
  await page.locator('#method-call').getByRole('button', {name: 'Call method'}).click();
  await seen(page.locator('#method-result', {hasText: '"idle"'}));
  // A method called from its form.
  await link('run').click();
  await page.locator('#method-call').getByLabel('service', {exact: true}).fill('web');
  await page.locator('#method-call').getByRole('button', {name: 'Call method'}).click();
  await seen(page.locator('#method-result', {hasText: '"started": "web"'}));
}

// A method that may write to stdout, with a JSON Schema hint for its arguments, as an MCP_APP publishes a tool.
async function callModesScenario() {
  const {page} = S.A;
  const app = pcall(`${S.research}/+`, '$.new.app', {name: 'Hinted', permissions: []}).id;
  const object = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false});
  pcall(app, '$.app.configure', {baseVersion: 0, manifest: {
    handlers: {main: {run: {command: '/bin/sh', args: ['-c', 'echo "raw $1"; pappai return "{\\"got\\":\\"$1\\"}"', 'sh', '{{input.arguments.id}}']}}},
    features: {'tools.get': {type: 'method', handler: 'main', description: 'Read one.', streams: {stdout: 'optional'},
      schema: {input: object({arguments: {type: 'object'}, out: {type: 'string', pattern: '^/'}, raw: {type: 'boolean'},
        answer: object({id: {type: 'string'}, action: {enum: ['accept', 'decline']}}, ['id', 'action'])})},
      hints: {'input.arguments': {format: 'json-schema', content: {$schema: 'http://json-schema.org/draft-07/schema#', ...object({id: {$ref: '#/definitions/id'}, note: {type: 'string'}}, ['id']),
        definitions: {id: {type: 'string', pattern: '^APT-', description: 'The ID of an appointment'}}}}}}}}});
  pcall(app, '$.lifecycle.start');
  await go(page, `/nodes/${app}/features/tools.get`);
  const form = page.locator('#method-call'), modes = page.getByRole('group', {name: 'Run as'});
  await seen(modes.getByRole('button', {name: 'Call', pressed: true}));
  assert(await modes.getByRole('button').count() === 2, 'a call and stdio are offered');
  const id = form.getByLabel('id', {exact: true});
  await id.fill('5');
  for (const absent of ['answer', 'out', 'note']) assert(await form.getByLabel(absent, {exact: true}).count() === 0 && await form.locator(`[data-field-path="/${absent}"]`).count() === 0, `${absent} waits for "Add field"`);
  // What breaks only the hint is a warning: the method decides.
  await seen(form.locator('.schema-warning'));
  if (process.env.PAPPAI_E2E_SHOTS) await page.screenshot({path: path.join(process.env.PAPPAI_E2E_SHOTS, 'call.png'), fullPage: true});
  await form.getByRole('button', {name: 'Call method'}).click();
  await seen(page.locator('#method-result', {hasText: '"got": "5"'}));
  // The arguments stay in the other form.
  await id.fill('APT-7');
  await gone(form.locator('.schema-warning'));
  await modes.getByRole('button', {name: 'Stdio'}).click();
  const launch = page.locator('.terminal-cli-form');
  await until(async () => await launch.getByLabel('id', {exact: true}).inputValue() === 'APT-7', 'the arguments stay');
  if (process.env.PAPPAI_E2E_SHOTS) await page.screenshot({path: path.join(process.env.PAPPAI_E2E_SHOTS, 'stdio.png'), fullPage: true});
  await launch.getByRole('button', {name: 'Run', exact: true}).click();
  await until(async () => (await page.locator('.terminal-column .xterm-rows').first().innerText()).includes('raw APT-7'), 'stdout appears on the screen');
  await page.locator('.terminal-column').getByRole('button', {name: 'Close terminal', exact: true}).click({modifiers: ['Shift']});
  await modes.getByRole('button', {name: 'Call', exact: true}).click();
  await until(async () => await id.inputValue() === 'APT-7', 'the arguments stay on the way back');
}

async function leaseScenario() {
  const {page} = S.A;
  const B = S.B;
  // Alice lends her rights to Bob.
  const menu = await treeMenu(page, S.alice);
  await menuItem(menu, 'New lease').click();
  const d = dialog(page);
  await seen(d.getByRole('heading', {name: 'New lease in Alice'}));
  await d.getByLabel('Name').fill('Alice for Bob');
  await d.getByLabel('Template').selectOption('full');
  await d.getByLabel('Holders (node IDs)').fill(S.bob);
  await d.getByRole('button', {name: 'Create'}).click();
  await seen(heading(page).filter({hasText: 'Alice for Bob'}));
  S.lease = nodeId(page);

  // Its files: everything Alice opened and her /tmp.
  await go(page, `/nodes/${S.lease}/files`);
  await editor(page).getByRole('tab', {name: 'Access'}).click();
  await editor(page).getByRole('cell', {name: '/tmp', exact: true}).click();
  await seen(editor(page).getByText("/tmp: RW, the lessor's /tmp"));
  await seen(editor(page).getByRole('cell', {name: '/workspace', exact: true}));

  // Bob sees it under his USER in the account menu and acts through it.
  await openMenu(B.page);
  const lease = option(B.page, 'Alice for Bob');
  await seen(lease);
  assert(await lease.getAttribute('data-lease') === '', 'the lease is listed as a lease');
  await chooseIdentity(B.page, 'Alice for Bob');
  await seen(B.page.locator('.account-menu[data-identity="lease"]'));
  await B.page.locator('#nav-files').click();
  await seen(B.page.locator('.files-tree [data-file-path="/"]'));
  await openMenu(B.page);
  assert(await B.page.locator('#nav-account').count() === 0, 'no Account link through a lease');
  await closeMenu(B.page);

  // Alice suspends it: Bob's tab returns to the chooser, which greys the lease with its reason.
  await go(page, `/nodes/${S.lease}/lease`);
  const ed = editor(page);
  await ed.getByRole('button', {name: 'Suspend'}).click();
  await seen(ed.getByRole('button', {name: 'Resume'}));
  await seen(chooser(B.page));
  await seen(B.page.locator('.identity-banner', {hasText: 'no longer available'}));
  const stale = choice(B.page, 'Alice for Bob');
  await seen(stale.getByText('suspended'));
  assert(await stale.isDisabled(), 'the suspended lease cannot be chosen');
  await choice(B.page, 'Bob').click();
  await ready(B.page);
  await openMenu(B.page);
  await until(async () => await lease.isDisabled() && (await lease.textContent()).includes('suspended'), 'the suspended lease is grey with its reason');
  // Resuming it updates Bob's menu without a reload.
  await ed.getByRole('button', {name: 'Resume'}).click();
  await until(async () => !(await lease.isDisabled()), 'the resumed lease is active again in Bob\'s menu');

  // Alice revokes it: it leaves Bob's menu.
  await ed.getByRole('button', {name: 'Revoke…'}).click();
  await page.locator('#lease-revoke').getByRole('button', {name: 'Revoke'}).click();
  await until(() => !exists(S.lease), 'the lease is gone');
  await until(async () => (await lease.count()) === 0, 'the revoked lease left Bob\'s menu');
  await closeMenu(B.page);
}

async function userStop() {
  const {page} = S.A;
  const ops = S.opsTab;
  await go(page, `/nodes/${S.aliceOps}`);
  await seen(heading(page).filter({hasText: 'Alice ops'}));
  await page.locator('#lifecycle-stop').click();
  // The tab acting as the stopped USER returns to the chooser and says why.
  await seen(chooser(ops));
  await seen(ops.locator('.identity-banner', {hasText: 'This user was stopped.'}));
  assert(await choice(ops, 'Alice ops').isDisabled(), 'the stopped USER cannot be chosen');
  // The other tab's menu shows it grey.
  await openMenu(page);
  await until(async () => await option(page, 'Alice ops').isDisabled() && (await option(page, 'Alice ops').textContent()).includes('stopped'), 'the stopped USER is grey');
  await closeMenu(page);
  // Started again: the menu follows at once; the chooser, which has no connection, after a reload.
  await page.locator('#lifecycle-start').click();
  await openMenu(page);
  await until(async () => !(await option(page, 'Alice ops').isDisabled()), 'the started USER is active in the menu');
  await closeMenu(page);
  await ops.reload();
  await enterAs(ops, 'Alice ops');
}

// The file browser in the sidebar.
const fileRow = (page, p) => page.locator(`.files-tree .tree-row[data-file-path="${p}"]`);
async function expandFolder(page, p) {
  const toggle = fileRow(page, p).locator('> .tree-entry-disclosure');
  await seen(toggle);
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await until(async () => (await toggle.getAttribute('aria-expanded')) === 'true', `${p} expanded`);
}
async function openFiles(page, ...folders) {
  await page.bringToFront();
  await page.locator('#nav-files').click();
  await seen(fileRow(page, '/'));
  for (const f of ['/', ...folders]) await expandFolder(page, f);
}
async function fileMenu(page, p) {
  await fileRow(page, p).locator('.tree-entry-name').click({button: 'right'});
  const menu = page.locator('#files-tree-menu');
  await seen(menu);
  return menu;
}
async function selectFiles(page, ...paths) {
  await fileRow(page, paths[0]).locator('.tree-entry-name').click();
  for (const p of paths.slice(1)) await fileRow(page, p).locator('.tree-entry-name').click({modifiers: ['Shift']});
  for (const p of paths) await until(async () => (await fileRow(page, p).getAttribute('data-selected')) === 'true', `${p} selected`);
}
const opsBar = page => page.locator('.files-operations');
const barSays = (page, text, timeout) => seen(opsBar(page).locator('[role="status"]', {hasText: text}), timeout);
async function dismissBar(page) {
  const b = opsBar(page).getByRole('button', {name: 'Dismiss'});
  if (await b.isVisible()) await b.click();
}
async function transferTo(page, menu, label, folder) {
  await menuItem(menu, label).click();
  const prompt = page.locator('#files-prompt');
  await prompt.getByLabel('Destination folder').fill(folder);
  await prompt.getByRole('button', {name: label.startsWith('Move') ? 'Move' : 'Copy'}).click();
}

async function filesScenario() {
  const {page} = S.A;
  sh(`mkdir -p /workspace/e2e/sub /workspace/e2e-shared && printf one > /workspace/e2e/a.txt && printf two > /workspace/e2e/sub/a.txt
mkdir -p /workspace/e2e/many && cd /workspace/e2e/many && i=0 && while [ $i -lt 400 ]; do printf "$i" > f$i.txt; i=$((i+1)); done`);
  // A second key of Alice's own over /workspace/e2e-shared.
  const files = pcall(S.alice, '$.files.get');
  pcall(S.alice, '$.files.set', {files: {...files.files, keys: {shared: {origin: '~', key: 'workspace', path: '/e2e-shared', access: 'RW'}}}, baseVersion: files.version});
  await go(page, '/');
  await openFiles(page, '/workspace', '/workspace/e2e');

  // Upload files through the folder's menu, and one dropped from the computer.
  let menu = await fileMenu(page, '/workspace/e2e');
  const chooserEvent = page.waitForEvent('filechooser');
  await menuItem(menu, 'Upload…').click();
  await (await chooserEvent).setFiles([{name: 'up1.txt', mimeType: 'text/plain', buffer: Buffer.from('uploaded one')},
    {name: 'up2.txt', mimeType: 'text/plain', buffer: Buffer.from('uploaded two')}]);
  await barSays(page, 'Uploaded 2');
  await seen(fileRow(page, '/workspace/e2e/up1.txt'));
  await dismissBar(page);
  await fileRow(page, '/workspace/e2e').evaluate(el => {
    const dt = new DataTransfer();
    dt.items.add(new File(['dropped'], 'dropped.txt', {type: 'text/plain'}));
    for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, {dataTransfer: dt, bubbles: true, cancelable: true}));
  });
  await barSays(page, 'Uploaded 1');
  await seen(fileRow(page, '/workspace/e2e/dropped.txt'));
  assert(sh('cat /workspace/e2e/dropped.txt') === 'dropped', 'the dropped file was uploaded');
  await dismissBar(page);

  // Move with a conflict: one dialog, keep both.
  await selectFiles(page, '/workspace/e2e/a.txt');
  await transferTo(page, await fileMenu(page, '/workspace/e2e/a.txt'), 'Move to…', '/workspace/e2e/sub');
  const conflicts = page.locator('#files-conflict-dialog');
  await seen(conflicts.getByRole('heading', {name: 'An item already exists'}));
  await conflicts.getByLabel('For all items').selectOption('keep-both');
  await conflicts.getByRole('button', {name: 'Continue'}).click();
  await barSays(page, 'Moved 1');
  await gone(fileRow(page, '/workspace/e2e/a.txt'));
  assert(sh('cat "/workspace/e2e/sub/a (2).txt"; printf /; cat /workspace/e2e/sub/a.txt') === 'one/two', 'keep both kept the existing file and renamed the moved one');
  await dismissBar(page);

  // Copy across keys.
  await selectFiles(page, '/workspace/e2e/up1.txt', '/workspace/e2e/up2.txt');
  await transferTo(page, await fileMenu(page, '/workspace/e2e/up2.txt'), 'Copy to…', '/workspace/e2e-shared');
  await barSays(page, 'Copied 2');
  assert(sh('cat /workspace/e2e-shared/up1.txt') === 'uploaded one', 'copied into the other key');
  await dismissBar(page);

  // Delete.
  await selectFiles(page, '/workspace/e2e/dropped.txt');
  menu = await fileMenu(page, '/workspace/e2e/dropped.txt');
  await menuItem(menu, 'Delete…').click();
  await page.locator('#files-prompt').getByRole('button', {name: 'Delete'}).click();
  await barSays(page, 'Deleted 1');
  await gone(fileRow(page, '/workspace/e2e/dropped.txt'));
  await dismissBar(page);

  // Download a file and a zip.
  let download = page.waitForEvent('download');
  await menuItem(await fileMenu(page, '/workspace/e2e/up2.txt'), 'Download').click();
  let d = await download;
  assert(readFileSync(await d.path(), 'utf8') === 'uploaded two', 'the downloaded file');
  await selectFiles(page, '/workspace/e2e/up1.txt', '/workspace/e2e/up2.txt');
  download = page.waitForEvent('download');
  await menuItem(await fileMenu(page, '/workspace/e2e/up1.txt'), 'Download as zip').click();
  d = await download;
  const zip = readFileSync(await d.path());
  assert(zip.subarray(0, 2).toString() === 'PK' && zip.includes('up1.txt') && zip.includes('uploaded two'), 'the zip holds both files');

  // A long batch: the 400 files of a folder (selected by clicking the first, then every check box), cancelled.
  await expandFolder(page, '/workspace/e2e/many');
  const selectMany = async () => {
    await fileRow(page, '/workspace/e2e/many/f0.txt').locator('.tree-entry-name').click();
    await page.locator('.files-tree .tree-row[data-file-path^="/workspace/e2e/many/"] input[type="checkbox"]:not(:checked)')
      .evaluateAll(boxes => { for (const box of boxes) box.click(); });
    await until(async () => (await page.locator('.files-tree .tree-row[data-file-path^="/workspace/e2e/many/"][data-selected="true"]').count()) === 400, '400 files selected');
  };
  await selectMany();
  await transferTo(page, await fileMenu(page, '/workspace/e2e/many/f1.txt'), 'Copy to…', '/workspace/e2e-shared');
  await barSays(page, /Copying \d+ of 400/);
  await opsBar(page).getByRole('button', {name: 'Cancel'}).click();
  await barSays(page, /^Cancelled · copied \d+/);
  const copied = Number(sh('ls /workspace/e2e-shared | grep -c "^f"').trim());
  assert(copied > 0 && copied < 400, `the cancelled batch stopped early (${copied} copied)`);
  await dismissBar(page);

  // A long batch and a reload: the tab attaches to it again.
  await selectMany();
  await transferTo(page, await fileMenu(page, '/workspace/e2e/many/f1.txt'), 'Copy to…', '/workspace/e2e-shared');
  // The files the cancelled batch copied already exist: one dialog, replace them.
  await seen(conflicts);
  await conflicts.getByLabel('For all items').selectOption('replace');
  await conflicts.getByRole('button', {name: 'Continue'}).click();
  await barSays(page, /Copying \d+ of 400/);
  await page.reload();
  await ready(page);
  await page.locator('#nav-files').click();
  await seen(opsBar(page).locator('[role="status"]', {hasText: /Copying \d+ of 400|Copied \d+/}));
  await barSays(page, /Copied \d+/, 120_000);
  assert(Number(sh('ls /workspace/e2e-shared | grep -c "^f"').trim()) === 400, 'the reloaded batch finished');
  await dismissBar(page);
}

// Moving /a/x/x onto /a: the existing /a/x holds the source, so only Skip and Keep both are offered and the source survives.
async function holdsSource() {
  const {page} = S.A;
  sh('mkdir -p /workspace/hs/x/x && printf kept > /workspace/hs/x/x/f.txt');
  await go(page, '/');
  await openFiles(page, '/workspace', '/workspace/hs', '/workspace/hs/x');
  await selectFiles(page, '/workspace/hs/x/x');
  await transferTo(page, await fileMenu(page, '/workspace/hs/x/x'), 'Move to…', '/workspace/hs');
  const conflicts = page.locator('#files-conflict-dialog');
  await seen(conflicts.getByRole('heading', {name: 'An item already exists'}));
  await seen(conflicts.getByText('holds the item itself'));
  const options = sel => sel.locator('option').evaluateAll(os => os.map(o => o.value).filter(Boolean));
  assert(JSON.stringify(await options(conflicts.getByLabel('For all items'))) === '["skip","keep-both"]', 'only Skip and Keep both for all items');
  assert(JSON.stringify(await options(conflicts.getByLabel('Answer for /workspace/hs/x/x'))) === '["skip","keep-both"]', 'only Skip and Keep both for the row');
  await conflicts.getByLabel('For all items').selectOption('keep-both');
  await conflicts.getByRole('button', {name: 'Continue'}).click();
  await barSays(page, 'Moved 1');
  assert(sh('cat "/workspace/hs/x (2)/f.txt"') === 'kept', 'the source was kept beside its old parent');
  await dismissBar(page);
}

async function cloneScenario() {
  const {page, context} = S.A;
  // Alice ops is cloned into the workspace (select it, then Copy here on the workspace).
  await go(page, `/nodes/${S.aliceOps}`);
  const menu = await treeMenu(page, '~');
  await menuItem(menu, 'Copy here').click();
  const clone = await until(() => discover().find(n => n.name === 'Alice ops' && n.id !== S.aliceOps)?.id, 'the clone appears');
  S.opsClone = clone;
  // A tab acts as the clone, then the original is deleted.
  const tab = await context.newPage();
  track(tab, 'alice-clone');
  await tab.goto(ORIGIN);
  await ready(tab);
  await openMenu(tab);
  await until(async () => (await option(tab, 'Alice ops').count()) === 2, 'both USERs named Alice ops are in the menu');
  await tab.locator(`.identity-option[title="${clone}"]`).click();
  await until(async () => (await accountMenu(tab).locator('summary').getAttribute('title')) === clone, 'the tab acts as the clone');
  const del = await treeMenu(page, S.aliceOps);
  await menuItem(del, 'Delete…').click();
  await dialog(page).getByRole('button', {name: 'Delete'}).click();
  await until(() => !exists(S.aliceOps), 'the original is deleted');
  // The clone's Files list folders (its keys do not depend on the original).
  await openFiles(tab, '/workspace');
  await seen(fileRow(tab, '/workspace/e2e'));
  await tab.reload();
  await ready(tab);
  await openFiles(tab, '/workspace');
  await seen(fileRow(tab, '/workspace/e2e'));
  await tab.close();

  // The same for an APP with an own key: cloned, the original deleted, its Files still open the key.
  const reader = pcall(`${S.guests}/+`, '$.new.app', {name: 'Reader', files: {open: [{action: 'open'}], keys: {docs: {path: '/workspace/e2e', access: 'R'}}}}).id;
  await go(page, `/nodes/${reader}`);
  await menuItem(await treeMenu(page, S.guests), 'Copy here').click();
  const readerClone = await until(() => discover().find(n => n.name === 'Reader' && n.id !== reader)?.id, 'the APP clone appears');
  pcall(reader, '$.node.delete');
  await go(page, `/nodes/${readerClone}/files`);
  const ed = editor(page);
  await seen(ed.locator('tr', {has: page.locator('strong', {hasText: /^docs$/})}));
  assert(await ed.locator('.setting-warning-text').count() === 0, 'the cloned APP\'s own key has no error');
  await ed.getByRole('tab', {name: 'Access'}).click();
  await seen(ed.locator('code', {hasText: /^\/workspace\/e2e$/}));
}

async function terminalScenario() {
  const {page} = S.A;
  await go(page, '/');
  await page.locator('#nav-terminal').click();
  await page.locator('#new-terminal').dblclick();
  const rows = page.locator('.terminal-column .xterm-rows').first();
  await seen(rows);
  await page.locator('.terminal-column .xterm').first().click();
  assert(await page.locator('.terminal-tree [data-terminal]').count() === 1, 'a double click opens one terminal');
  await until(async () => (await rows.innerText()).includes('#'), 'the prompt');
  await page.keyboard.type('echo e2e-$((6*7))\n');
  await until(async () => (await rows.innerText()).includes('e2e-42'), 'echo printed its output');
  await page.keyboard.type('stty size\n');
  const size = async () => { const m = [...(await rows.innerText()).matchAll(/^(\d+) (\d+)\s*$/gm)]; return m.at(-1)?.slice(1).join(' '); };
  const before = await until(size, 'stty size printed');
  await page.setViewportSize({width: 1100, height: 700});
  await sleep(800);
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('clear; stty size\n');
  await until(async () => { const s = await size(); return s && s !== before; }, `the terminal was resized from ${before}`);
  await page.keyboard.type('exit\n');
  await seen(page.locator('.terminal-tree [aria-label*="exit code 0"], .terminal-tree [title*="exit code 0"]'));
  await page.setViewportSize({width: 1440, height: 900});
  const close = async () => {
    await page.locator('.terminal-column').getByRole('button', {name: 'Close terminal', exact: true}).click({modifiers: ['Shift']});
    await gone(page.locator('.terminal-column .xterm'));
  };
  await close();
  const shows = (text, what) => until(async () => (await rows.innerText()).includes(text), what);

  // A running terminal restarts only after a question.
  await page.locator('#new-terminal').click();
  await shows('#', 'the prompt');
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('X=kept; echo ready-$X\n');
  await shows('ready-kept', 'the shell runs');
  const restart = page.locator('.terminal-column').getByRole('button', {name: 'Restart', exact: true});
  const asked = page.dialogs.length;
  await restart.click();
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('echo still-$X\n');
  await shows('still-kept', 'the process goes on after a refusal');
  page.acceptDialogs = true;
  await restart.click();
  await until(async () => { const text = await rows.innerText(); return !text.includes('still-kept') && text.includes('#'); }, 'the new shell shows its prompt');
  page.acceptDialogs = false;
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('echo "new-[$X]"\n');
  await shows('new-[]', 'a new shell runs');
  assert(page.dialogs.slice(asked).join('|') === Array(2).fill('confirm: Restart this terminal and end its running process?').join('|'), `the restart asks: ${page.dialogs.slice(asked)}`);
  await close();

  // Files: a shell in the folder, and a command that is typed but not run.
  sh('mkdir -p "/workspace/e2e dir" && printf \'#!/bin/sh\\necho "ran-$1"\\n\' > "/workspace/e2e dir/hi you.sh" && chmod 755 "/workspace/e2e dir/hi you.sh"');
  await openFiles(page, '/workspace');
  const fromFiles = async (path, item) => {
    await menuItem(await fileMenu(page, path), item).click();
    await shows('#', 'the prompt');
  };
  await seen(fileRow(page, '/workspace/e2e dir'));
  await fromFiles('/workspace/e2e dir', 'Open shell here');
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('echo "in-[$(pwd)]"\n');
  await shows('in-[/workspace/e2e dir]', 'the shell starts in the folder');
  await close();
  await openFiles(page, '/workspace/e2e dir');
  await seen(fileRow(page, '/workspace/e2e dir/hi you.sh'));
  await fromFiles('/workspace/e2e dir/hi you.sh', 'Run');
  await shows("'./hi you.sh'", 'the command is typed');
  await sleep(500);
  assert(!(await rows.innerText()).includes('ran-'), 'the command is not run');
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('ok\n');
  await shows('ran-ok', 'the command runs with the added argument');
  await close();
  await go(page, '/terminal');
  await seen(page.getByText('Page not found.'));
  await go(page, '/');
}

// upload and download between a shell of the panel and the browser.
async function transfersScenario() {
  const {page} = S.A;
  sh('rm -rf /workspace/e2e-up && mkdir -p /workspace/e2e-up && printf \'#!/bin/sh\\necho "count-$(wc -c)"\\n\' > /workspace/e2e-up/count.sh && chmod 755 /workspace/e2e-up/count.sh && printf "file text" > /workspace/e2e-up/out.txt');
  await go(page, '/');
  await openFiles(page, '/workspace');
  await menuItem(await fileMenu(page, '/workspace/e2e-up'), 'Open shell here').click();
  const rows = page.locator('.terminal-column .xterm-rows').first();
  const shows = (text, what) => until(async () => (await rows.innerText()).includes(text), what);
  await shows('#', 'the prompt');
  const focus = () => page.locator('.terminal-column .terminal-screen').first().click();
  const requests = page.locator('.terminal-column .terminal-transfer');
  const content = async download => readFileSync(await download.path(), 'utf8');
  await focus();

  // Right after Enter: at once.
  let download = page.waitForEvent('download');
  await page.keyboard.type('download out.txt; echo "code-$?"\n');
  assert((await download).suggestedFilename() === 'out.txt', 'the download has the name of the file');
  assert(await content(await download) === 'file text', 'the download has the content');
  await shows('code-0', 'download succeeds');
  let chooser = page.waitForEvent('filechooser');
  await page.keyboard.type('clear; upload in.txt; echo "up-$?"\n');
  await (await chooser).setFiles({name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('from the browser')});
  await shows('up-0', 'upload succeeds');
  assert(sh('cat /workspace/e2e-up/in.txt').trim() === 'from the browser', 'the file arrived');

  // Later, and for the second request of one command: a line under the terminal, in every tab.
  const other = await page.context().newPage();
  track(other, 'alice-twin');
  // Like a duplicated tab: the same identity, whatever this browser chose last.
  await other.addInitScript(saved => { for (const [k, v] of Object.entries(saved)) sessionStorage.setItem(k, v); }, await page.evaluate(() => ({...sessionStorage})));
  await other.goto(page.url());
  await other.locator('#nav-terminal').click();
  await other.locator('.terminal-tree [data-terminal]').first().click();
  // Both pages count as focused here, and the new one claims the terminal a moment after it opens.
  await seen(other.locator('.terminal-column .terminal-view:not([data-readonly])'));
  await sleep(500);
  await page.bringToFront();
  await focus();   // takes the terminal back from the other tab
  await gone(page.locator('.terminal-column .terminal-view[data-readonly]'));
  await sleep(500);
  await focus();
  await page.keyboard.type('clear; sleep 7; upload -d many --prompt "Two files, please"; echo "many-$?"\n');
  await seen(requests.getByText('Two files, please'));
  const twin = other.locator('.terminal-column .terminal-transfer');
  await seen(twin.getByText('Two files, please'));
  await seen(other.locator('.terminal-tree [aria-label="Waits for a file"]'));
  await page.screenshot({path: path.join(tmpdir(), 'pappai-transfer-rows.png')});
  chooser = other.waitForEvent('filechooser');
  await twin.getByRole('button', {name: 'Choose files'}).click();
  await (await chooser).setFiles(['a', 'b'].map(name => ({name, mimeType: 'text/plain', buffer: Buffer.from(name)})));
  await shows('many-0', 'both files are saved');
  await gone(requests);
  await gone(twin);
  await other.close();
  assert(sh('cat /workspace/e2e-up/many/a /workspace/e2e-up/many/b').trim() === 'ab', 'both files arrived');
  await focus();
  await page.keyboard.type('clear; sleep 7; download out.txt; echo "stop-$?"\n');
  await requests.getByRole('button', {name: 'Cancel'}).click();
  await shows('stop-1', 'a cancelled download fails');
  // In the floating window: a pipe asks twice, and the buttons are inside of the window.
  await page.locator('.terminal-pip-button').first().click();
  const pip = (fn, arg) => page.evaluate(`(${fn})(documentPictureInPicture.window, ${JSON.stringify(arg)})`);
  await until(() => pip(w => !!w?.document.querySelector('.xterm-rows')?.textContent.includes('#')), 'the floating terminal');
  // A headless browser ignores the size of the window, so its content gets narrow instead.
  await pip(w => { Object.assign(w.document.querySelector('.terminal-pip-screen').style, {flex: 'none', height: '100%', width: '500px'}); });
  const right = () => pip(w => [...w.document.querySelectorAll('.terminal-transfer button')].find(b => b.textContent === 'Download')?.getBoundingClientRect().right);
  await pip(w => { const data = new w.DataTransfer(); data.setData('text/plain', "clear; upload | tr '[:lower:]' '[:upper:]' | download --name up.txt\r");
    w.document.querySelector('.xterm-helper-textarea').dispatchEvent(new w.ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true})); });
  await until(() => pip(w => !!w.document.querySelector('.terminal-transfer input[type=file]')), 'the request for a file');
  await pip(w => {
    const input = w.document.querySelector('.terminal-transfer input[type=file]'), data = new w.DataTransfer();
    data.items.add(new w.File(['small letters'], 'small.txt'));
    input.files = data.files;
    input.dispatchEvent(new w.Event('change', {bubbles: true}));
  });
  await until(right, 'the button of the download');
  assert(await right() <= 500, 'the button is inside of the window');
  download = page.waitForEvent('download');
  await pip(w => [...w.document.querySelectorAll('.terminal-transfer button')].find(b => b.textContent === 'Download').click());
  assert(await content(await download) === 'SMALL LETTERS', 'the changed file arrived');
  await until(() => pip(w => !w.document.querySelector('.terminal-transfer')), 'the end of the transfers');
  await pip(w => w.close());

  await page.locator('.terminal-column').getByRole('button', {name: 'Close terminal', exact: true}).click({modifiers: ['Shift']});
  await gone(page.locator('.terminal-column .xterm'));

  // A computer file dropped on a program.
  await openFiles(page, '/workspace/e2e-up');
  const program = fileRow(page, '/workspace/e2e-up/count.sh');
  await seen(program);
  await program.evaluate(el => {
    const data = new DataTransfer();
    data.items.add(new File(['12345'], 'five.txt'));
    for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, {dataTransfer: data, bubbles: true, cancelable: true}));
  });
  await shows('| ./count.sh', 'the command is typed');
  await focus();
  await page.keyboard.press('Enter');
  await shows('count-5', 'the program reads the dropped file');
  await page.locator('.terminal-column').getByRole('button', {name: 'Close terminal', exact: true}).click({modifiers: ['Shift']});
  await gone(page.locator('.terminal-column .xterm'));
  await go(page, '/');
}

async function methodTerminal() {
  const {page} = S.A;
  const tools = pcall(`${S.research}/+`, '$.new.app', {name: 'Tools', permissions: []}).id;
  pcall(tools, '$.app.configure', {baseVersion: 0, manifest: {
    handlers: {files: {run: {command: '/bin/sh', cwd: '/tmp'}}, tty: {run: {command: '/bin/sh', args: ['-c', 'printf "Your name: "; read n; echo "Hi, $n"']}},
      home: {run: {command: '/bin/sh', args: ['-c', 'pappai --as "$1" files read /workspace/e2e-terminal.txt; read n', 'sh', '{{call.lent}}']}}},
    features: {'tool.shell': {type: 'method', handler: 'tty', description: 'An interactive greeting.', streams: {terminal: 'required'}},
      'tool.files': {type: 'method', handler: 'files', description: 'A shell of the APP.', streams: {terminal: 'required'}},
      'tool.home': {type: 'method', handler: 'home', lease: true, description: 'Read a file of the caller.', streams: {terminal: 'required'}}}}});
  sh('mkdir -p /workspace/e2e-files && printf "lent to a terminal" > /workspace/e2e-terminal.txt');
  pcall(tools, '$.lifecycle.start');
  await go(page, `/nodes/${tools}/features/tool.shell`);
  const hide = page.getByRole('button', {name: 'Hide terminal'});
  if (await hide.isVisible()) await hide.click();
  await page.getByRole('button', {name: 'Run', exact: true}).first().click();
  const rows = page.locator('.terminal-column .xterm-rows').first();
  await until(async () => (await rows.innerText()).includes('Your name:'), 'the method asks on its terminal');
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('Ann\n');
  await until(async () => (await rows.innerText()).includes('Hi, Ann'), 'the method answered on its terminal');
  await page.locator('.terminal-column').getByRole('button', {name: 'Close terminal', exact: true}).click();
  await gone(page.locator('.terminal-column .xterm'));
  assert(await page.getByRole('button', {name: 'Run with your permissions'}).count() === 0, 'a method that takes no lease has one button');

  // The browser answers the APP's upload and download: never by itself, even right after a key press.
  const requests = page.locator('.terminal-column .terminal-transfer');
  const focus = () => page.locator('.terminal-column .xterm').first().click();
  const shows = (text, what) => until(async () => (await rows.innerText()).includes(text), what);
  const exchange = async () => {
    await focus();
    await page.keyboard.type('clear; echo from-the-app > r.txt; download r.txt; echo "down-$?"\n');
    await seen(requests.getByText('Tools: download r.txt'));
    const download = page.waitForEvent('download');
    await requests.getByRole('button', {name: 'Download'}).click();
    assert(readFileSync(await (await download).path(), 'utf8') === 'from-the-app\n', 'the file of the APP arrived');
    await shows('down-0', 'download succeeds');
    await focus();
    await page.keyboard.type('clear; upload in.txt; cat in.txt; echo "up-$?"\n');
    await seen(requests.getByText('Tools: upload in.txt'));
    const chooser = page.waitForEvent('filechooser');
    await requests.getByRole('button', {name: 'Choose file'}).click();
    await (await chooser).setFiles({name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('for the app ')});
    await shows('for the app up-0', 'the APP reads the chosen file');
    await gone(requests);
  };
  const close = async () => {
    await page.locator('.terminal-column').getByRole('button', {name: 'Close terminal', exact: true}).click({modifiers: ['Shift']});
    await gone(page.locator('.terminal-column .xterm'));
  };
  await go(page, `/nodes/${tools}/features/tool.files`);
  if (await hide.isVisible()) await hide.click();
  await page.getByRole('button', {name: 'Run', exact: true}).first().click();
  await shows('/tmp #', 'the shell of the APP');
  await exchange();
  await close();
  // The same method from a shell of the panel.
  await go(page, '/');
  await openFiles(page, '/workspace');
  await menuItem(await fileMenu(page, '/workspace/e2e-files'), 'Open shell here').click();
  await shows('#', 'the prompt');
  await focus();
  await page.keyboard.type(`clear; pappai call ${tools} tool.files --tty\n`);
  await shows('/tmp #', 'the shell of the APP inside the shell');
  await exchange();
  await close();

  // The second button lends everything for the run, after a question.
  await go(page, `/nodes/${tools}/features/tool.home`);
  if (await hide.isVisible()) await hide.click();
  await page.getByRole('button', {name: 'Run with your permissions'}).click();
  await page.locator('#lend-all').getByRole('button', {name: 'Continue'}).click();
  await until(async () => (await rows.innerText()).includes('lent to a terminal'), 'the method reads with the rights of the caller');
  await page.locator('.terminal-column .xterm').first().click();
  await page.keyboard.type('\n');
  await page.locator('.terminal-column').getByRole('button', {name: 'Close terminal', exact: true}).click();
  await gone(page.locator('.terminal-column .xterm'));
}

async function accountsScenario() {
  const {page} = S.A;
  // Owners see Accounts in the account menu (as a USER they need $.accounts.list; Alice's permits allow it).
  await go(page, '/');
  await openMenu(page);
  await page.locator('#nav-accounts').click();
  await page.waitForURL(/\/nodes\/~\/accounts$/);
  const list = page.locator('.account-page');
  await list.getByLabel('Search accounts by email').fill('bob@');
  const rows = list.locator('.accounts-table tbody tr');
  await until(async () => (await rows.count()) === 1 && (await rows.first().textContent()).includes(S.bobEmail), 'the search finds only Bob');
  assert(!(await rows.first().textContent()).includes('never signed in'), 'Bob\'s last sign-in is shown');
  await rows.first().click();
  const card = page.locator('.account-card');
  await seen(card.getByRole('heading', {name: S.bobEmail}));
  await seen(card.getByText(S.bobAccount));
  await seen(card.getByText('Bob', {exact: true}));
  // An owner sends a sign-in link from the card.
  const since = smtp.mails.length;
  await card.getByRole('button', {name: 'Send sign-in link'}).click();
  await seen(card.getByText(`A sign-in link was sent to ${S.bobEmail}.`));
  assert((await smtp.link(S.bobEmail, since)).startsWith(`${ORIGIN}/enroll?token=`), 'the link arrives');
  await card.getByRole('button', {name: 'All accounts'}).click();
  await list.getByLabel('Search accounts by email').fill('alice');
  await until(async () => (await rows.count()) === 1 && (await rows.first().textContent()).includes('Owner'), 'Alice is listed as an owner');
}

async function connectScenario() {
  const {page} = S.A;
  const redirect = 'https://client.e2e.test/callback';
  const reg = await fetch(`${ORIGIN}/oauth/register`, {method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({client_name: 'E2E Client', redirect_uris: [redirect]})});
  assert(reg.status === 201, `registration answers 201, not ${reg.status}`);
  const client = await reg.json();
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(8).toString('hex');
  let returned = null;
  await page.route('https://client.e2e.test/**', route => { returned = route.request().url(); return route.fulfill({status: 200, contentType: 'text/html', body: '<h1>Client got it</h1>'}); });
  const q = new URLSearchParams({response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state});
  await page.goto(`${ORIGIN}/oauth/authorize?${q}`);
  await page.waitForURL(/\/connect\?request=/);
  const host = page.locator('h1 .connect-host');
  await seen(host);
  assert((await host.textContent()) === 'client.e2e.test', 'the consent page names the redirect host');
  const big = await host.evaluate(e => parseFloat(getComputedStyle(e).fontSize) > parseFloat(getComputedStyle(e.closest('section')).fontSize));
  assert(big, 'the redirect host is shown large');
  await seen(page.getByText('It calls itself “E2E Client” (not verified).'));
  await page.getByLabel('Act as').selectOption(S.alice);
  await page.getByLabel('Access').selectOption('full');
  await page.getByRole('button', {name: 'Allow'}).click();
  await until(() => returned, 'the browser returns to the client');
  const back = new URL(returned);
  assert(back.searchParams.get('state') === state, 'the state comes back');
  const code = back.searchParams.get('code');
  assert(code, 'a code comes back');
  await page.unroute('https://client.e2e.test/**');

  const tok = await fetch(`${ORIGIN}/oauth/token`, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: redirect, code_verifier: verifier})});
  assert(tok.ok, `the token endpoint answers ${tok.status}`);
  const {access_token} = await tok.json();
  const mcp = (body, session) => fetch(`${ORIGIN}/api/mcp`, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream',
    authorization: `Bearer ${access_token}`, ...(session ? {'mcp-session-id': session} : {})}, body: JSON.stringify(body)});
  const init = await mcp({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'e2e', version: '1'}}});
  assert(init.ok, `initialize answers ${init.status}`);
  const session = init.headers.get('mcp-session-id');
  assert(session, 'initialize opens a session');
  await mcp({jsonrpc: '2.0', method: 'notifications/initialized'}, session);
  const list = await (await mcp({jsonrpc: '2.0', id: 2, method: 'tools/list'}, session)).json();
  const tools = list.result?.tools?.map(t => t.name) ?? [];
  assert(tools.includes('pappai_call') && tools.includes('pappai_me'), `tools/list: ${JSON.stringify(list).slice(0, 300)}`);

  // The lease of the connection is in the tree under Alice, with the client's host.
  const lease = discover().find(n => n.type === 'lease' && n.parentId === S.alice && n.name === 'E2E Client');
  assert(lease, 'the Connect lease is under Alice');
  await go(page, '/');
  const branch = treeRow(page, S.alice).locator('.disclosure');
  await seen(branch);
  if ((await branch.getAttribute('aria-expanded')) !== 'true') await branch.click();
  await seen(treeRow(page, lease.id));
  await treeRow(page, lease.id).locator('.tree-node').click();
  await seen(heading(page).filter({hasText: 'E2E Client'}));
  await go(page, `/nodes/${lease.id}/lease`);
  await seen(editor(page).locator('.lease-facts').getByText('client.e2e.test'));
}

async function emailChange() {
  const {page} = S.A;
  // The new address gets a confirmation link once a passkey confirmed the change.
  await go(page, `/nodes/${S.alice}/account`);
  const account = page.locator('.account-page');
  await account.getByRole('button', {name: 'Change email'}).click();
  const d = page.locator('#email-change');
  const email = 'alice.new@e2e.test';
  await d.getByLabel('New email address').fill(email);
  const since = smtp.mails.length;
  await d.getByRole('button', {name: 'Send confirmation link'}).click();
  await seen(d.getByText('A confirmation link is on its way'));
  const link = await smtp.link(email, since);
  assert(link.startsWith(`${ORIGIN}/confirm-email?token=`), `a confirmation link: ${link}`);
  const confirm = await S.A.context.newPage();
  track(confirm, 'confirm-email');
  await confirm.goto(link);
  await seen(confirm.getByText('Your account now uses the new address'));
  await confirm.close();
  assert(pcall('~', '$.accounts.get', {account: S.aliceAccount}).email === email, 'the account uses the new address');
  S.aliceEmail = email;
  await d.getByRole('button', {name: 'Close'}).click();
}

async function consoleScenario() {
  const {page, context} = S.A;
  await go(page, '/');
  const con = await context.newPage();
  track(con, 'console');
  await con.goto(`${ORIGIN}/console`);
  await seen(con.getByRole('columnheader', {name: 'Identity'}));
  // Operations of the workspace tab are logged with its identity, and can be filtered by it.
  await page.reload();
  await ready(page);
  await seen(con.getByRole('cell', {name: S.alice, exact: true}));
  await con.getByLabel('Identity').fill(S.alice);
  const rows = con.getByRole('tabpanel', {name: 'Log'}).locator('.console-table tbody tr');
  let ids = [];
  await until(async () => {
    ids = await rows.locator('td.console-id').allTextContents();
    return ids.length > 0 && ids.every(t => t === S.alice);
  }, 'the log is filtered by the identity').catch(async e => { throw new Failure(`${e.message}: ${[...new Set(ids)].join(', ')} (${ids.length} rows, filter "${await con.getByLabel('Identity').inputValue()}")`); });
  // The window list shows the identity of each tab.
  await con.getByRole('tab', {name: 'Windows'}).click();
  await seen(con.getByRole('cell', {name: S.alice, exact: true}));
  await con.close();
}

// ---- main ----

let exitCode = 0;
try {
  await setup();
  const all = [
    ['sign-in', signInAndPasskeys, []], ['two-tabs', twoTabs, ['sign-in']], ['owner', ownerElevation, ['sign-in']],
    ['create', treeAndCreate, ['sign-in']], ['no-right', noRightPopup, ['create']],
    ['access', accessScenario, ['create']], ['files-settings', filesSettings, ['create']], ['environment', environmentScenario, ['create']],
    ['limits', limitsScenario, ['create']], ['members', membersScenario, ['create']],
    ['app', appScenario, ['create']], ['features', featuresScenario, ['create']], ['call-modes', callModesScenario, ['create']], ['lease', leaseScenario, ['create']],
    ['user-stop', userStop, ['two-tabs']], ['files', filesScenario, ['sign-in']], ['holds-source', holdsSource, ['sign-in']], ['clone', cloneScenario, ['create', 'files', 'two-tabs']],
    ['terminal', terminalScenario, ['sign-in']], ['transfers', transfersScenario, ['sign-in']], ['method-terminal', methodTerminal, ['create']],
    ['accounts', accountsScenario, ['create']], ['connect', connectScenario, ['sign-in']], ['email-change', emailChange, ['sign-in']], ['console', consoleScenario, ['sign-in']],
  ];
  // PAPPAI_E2E_ONLY also runs the scenarios the chosen ones need.
  for (const [name, , needs] of [...all].reverse()) if (ONLY?.has(name)) for (const n of needs) ONLY.add(n);
  for (const [name, fn, needs] of all) await scenario(name, fn, needs);
} catch (e) {
  log(`setup failed: ${e.stack ?? e.message}`);
  const files = await saveFailure('setup').catch(() => []);
  results.push({name: 'setup', status: 'fail', error: e, files});
} finally {
  if (results.some(r => r.status === 'fail') && !KEEP) {
    try { mkdirSync(ARTIFACTS, {recursive: true}); writeFileSync(path.join(ARTIFACTS, 'controller.log'), docker('logs', RUN)); log(`controller log: ${path.join(ARTIFACTS, 'controller.log')}`); } catch {}
  }
  await cleanup();
  console.log('\nResults:');
  for (const r of results) console.log(`  ${r.status.toUpperCase().padEnd(7)} ${r.name}${r.ms ? ` (${(r.ms / 1000).toFixed(1)} s)` : ''}${r.error ? ` — ${r.error.message.split('\n')[0]}` : ''}`);
  exitCode = results.some(r => r.status === 'fail') ? 1 : 0;
}
process.exit(exitCode);
