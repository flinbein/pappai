// Browser end-to-end checks of the controller and the panel (pappai-web) together.
//
//   node tests/browser-e2e.mjs        (npm run test:browser)
//
// Builds the panel (or takes PAPPAI_WEB_DIST) and the controller image, runs one container with its own configuration,
// a tiny SMTP sink for sign-in codes and headless Chrome with a virtual passkey authenticator, then walks through the
// panel's scenarios. Everything it starts is removed at the end. On a failure it saves screenshots and the console log
// of every open page and prints their paths.
//
// Environment: PAPPAI_WEB_REPO (the panel checkout, default ../pappai-web/.dev/worktrees/v2 next to this repository's
// main checkout), PAPPAI_WEB_DIST (a built panel; skips the build), PAPPAI_CHROME_BIN, PAPPAI_E2E_KEEP=1 (keep the
// container and temporary files for inspection), PAPPAI_E2E_ONLY (comma-separated scenario names).
import { execFileSync, spawnSync } from 'node:child_process';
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
  const context = await browser.newContext({acceptDownloads: true, viewport: {width: 1280, height: 900}});
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const {authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator', {options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true}});
  track(page, name);
  return {context, page, cdp, authenticatorId, name};
}

// Console output and dialogs of a page. Dialogs (prompt, confirm) are answered from page.answers, in order; without a
// planned answer a confirm is accepted and a prompt keeps its default.
function track(page, name) {
  pages.add(page);
  const lines = [];
  consoleLogs.set(page, {name, lines});
  page.answers = [];
  page.dialogs = [];
  page.on('console', m => lines.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => lines.push(`[pageerror] ${e.message}`));
  page.on('dialog', async d => {
    page.dialogs.push(`${d.type()}: ${d.message()}`);
    const a = page.answers.shift();
    if (a === false) await d.dismiss();
    else await d.accept(typeof a === 'string' ? a : d.defaultValue());
  });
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

// ---- panel helpers ----

let ORIGIN;
const smtp = smtpSink();

// Opens an emailed enroll link in the page and creates a passkey there; the page then sends the person to sign in.
// The panel's enroll page is planned: its labels here are the expected ones.
async function enrollFromLink(p, link) {
  assert(link.startsWith(`${ORIGIN}/enroll?token=`), `an enroll link on the panel origin: ${link}`);
  await p.page.goto(link);
  await seen(p.page.getByRole('heading', {name: 'Create a passkey'}));
  await p.page.getByRole('button', {name: 'Create a passkey'}).click();
  await p.page.waitForURL(u => !u.pathname.startsWith('/enroll'), {timeout: TIMEOUT});
}

// A new person: ask for a link, open it from the mail and create a passkey, then sign in with that passkey.
async function signInWithLink(p, email) {
  await p.page.goto(ORIGIN);
  await seen(p.page.getByRole('heading', {name: 'Sign in to your workspace'}));
  await p.page.getByText('Lost access? Email me a link').click();
  await p.page.getByLabel('Email').fill(email);
  const since = smtp.mails.length;
  await p.page.getByRole('button', {name: 'Send link'}).click();
  await seen(p.page.getByText('If an account uses this address, a link is on its way.'), 60_000);
  await enrollFromLink(p, await smtp.link(email, since));
  await seen(p.page.getByRole('heading', {name: 'Sign in to your workspace'}));
  await p.page.getByRole('button', {name: 'Sign in with passkey'}).click();
}

const switcher = page => page.getByLabel('Act as');
async function identityLabel(page) {
  return switcher(page).evaluate(s => s.selectedOptions[0]?.textContent?.trim() ?? '');
}
async function chooseIdentity(page, id) {
  await switcher(page).selectOption(id);
  await until(async () => (await switcher(page).inputValue()) === id, `identity ${id} chosen`);
}
const nav = (page, name) => page.locator('.v2-nav').getByRole('link', {name, exact: true}).click();

const treeRow = (page, name) => page.locator('.v2-tree .v2-row').filter({has: page.getByRole('link', {name: new RegExp(`(^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)})}).first();
async function openNode(page, name) {
  await nav(page, 'Workspace');
  await treeRow(page, name).getByRole('link').click();
  await seen(page.locator('.v2-node h1', {hasText: name}));
}
async function menuItem(page, node, label) {
  await treeRow(page, node).getByRole('button', {name: `Actions for ${node}`}).click();
  const item = page.locator('.v2-menu').getByRole('menuitem', {name: label, exact: true});
  await seen(item);
  return item;
}
async function tab(page, name) {
  await page.getByRole('tab', {name, exact: true}).click();
  await until(async () => (await page.getByRole('tab', {name, exact: true}).getAttribute('aria-selected')) === 'true', `tab ${name}`);
}
async function setJson(page, label, value) {
  const area = page.getByLabel(label, {exact: true});
  await seen(area);
  await area.fill(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}
const panelStatus = page => page.locator('.v2-json [role="status"]');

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
    // A scenario that hangs (an unanswered dialog, a lost event) fails instead of stopping the run.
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
  const webRepo = process.env.PAPPAI_WEB_REPO ?? path.resolve(ROOT, '..', '..', '..', '..', 'pappai-web', '.dev', 'worktrees', 'v2');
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
    limits: {memory: 1024 ** 3, cpu: 2, processes: 512, tmp: 256 * 1024 * 1024},
    apps: {host: `pappai-app-{id}.localhost:${port}`},
  };
  const configFile = path.join(TMP, 'pappai.json');
  writeFileSync(configFile, JSON.stringify(config, null, 2));
  docker('run', '-d', '--name', RUN, '-p', `127.0.0.1:${port}:8080`, '--add-host', 'host.docker.internal:host-gateway',
    '--cap-add', 'SYS_ADMIN', '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined', '--security-opt', 'systempaths=unconfined', '--cgroupns=private',
    '-v', `${configFile}:/run/secrets/pappai:ro`, '-v', `${path.resolve(dist)}:/opt/pappai-web:ro`, RUN);
  await until(async () => (await fetch(`${ORIGIN}/api/auth/session`, {signal: AbortSignal.timeout(2000)})).status === 401,
    'the controller answers', 60_000).catch(e => { throw new Error(`${e.message}\n${docker('logs', '--tail', '40', RUN)}`); });
  await until(() => existsSync(path.join(dist, 'index.html')) && fetch(ORIGIN).then(r => r.ok), 'the panel is served', 10_000);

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
  await signInWithLink(A, S.aliceEmail);
  // Two USERs: the tab asks which one to act as.
  await seen(A.page.getByRole('heading', {name: 'Act as'}));
  await A.page.locator('.v2-choose').getByRole('button', {name: 'Alice', exact: true}).click();
  await seen(A.page.locator('.v2-tree'));
  assert(await identityLabel(A.page) === 'Alice', 'the tab acts as Alice');

  // Identity per tab: a second tab starts with the last identity of this browser and keeps its own choice.
  const second = await A.context.newPage();
  track(second, 'alice-tab2');
  await second.goto(ORIGIN);
  await seen(second.locator('.v2-tree'));
  assert(await identityLabel(second) === 'Alice', 'a new tab starts with the last identity');
  await chooseIdentity(second, S.aliceOps);
  await A.page.reload();
  await seen(A.page.locator('.v2-tree'));
  assert(await identityLabel(A.page) === 'Alice', 'the first tab keeps its identity after the other tab switched');
  await second.reload();
  await seen(second.locator('.v2-tree'));
  assert(await identityLabel(second) === 'Alice ops', 'the second tab keeps its own identity');
  await second.close();

  // The account page: the passkey from the first sign-in, removed; adding one then goes through an emailed link.
  await nav(A.page, 'Account');
  await seen(A.page.getByRole('heading', {name: 'Your account'}));
  const keys = A.page.locator('section.v2-form h2:has-text("Passkeys") + ul > li');
  await until(async () => (await keys.count()) === 1, 'one passkey after the first sign-in');
  A.page.answers.push(true);
  await keys.first().getByRole('button', {name: 'Remove'}).click();
  await until(async () => (await keys.count()) === 0, 'the passkey is removed');
  await A.cdp.send('WebAuthn.clearCredentials', {authenticatorId: A.authenticatorId});
  const since = smtp.mails.length;
  await A.page.getByRole('button', {name: 'Add a passkey'}).click();
  await seen(A.page.getByText(/link was sent to alice@e2e\.test/));
  // The link opens in the same browser, still signed in; the enroll page works with or without a session.
  await enrollFromLink(A, await smtp.link(S.aliceEmail, since));
  await A.page.goto(ORIGIN);
  await seen(A.page.locator('.v2-switcher, .v2-choose'));
  if (await A.page.locator('.v2-choose').isVisible()) await A.page.locator('.v2-choose').getByRole('button', {name: 'Alice', exact: true}).click();
  await nav(A.page, 'Account');
  await until(async () => (await keys.count()) === 1, 'the new passkey is listed');

  // Sign out, then sign in with the passkey.
  await A.page.getByRole('button', {name: 'Sign out'}).click();
  await seen(A.page.getByRole('heading', {name: 'Sign in to your workspace'}));
  await A.page.getByRole('button', {name: 'Sign in with passkey'}).click();
  await seen(A.page.locator('.v2-switcher, .v2-choose'));
  if (await A.page.locator('.v2-choose').isVisible()) await A.page.locator('.v2-choose').getByRole('button', {name: 'Alice', exact: true}).click();
  await seen(A.page.locator('.v2-switcher'));
  assert(await identityLabel(A.page) === 'Alice', 'signed in with the passkey as Alice');
}

async function ownerElevation() {
  const {page} = S.A;
  await switcher(page).selectOption('~');
  await seen(page.locator('.v2-switcher.owner'));
  const text = await page.locator('.v2-elevation').textContent();
  assert(/^Owner · 1[45]:\d\d$/.test(text.trim()), `the owner identity shows the time left: ${text}`);
  const color = await page.locator('.v2-elevation').evaluate(e => getComputedStyle(e).color);
  assert(color === 'rgb(204, 0, 0)', `the owner identity is red: ${color}`);
  // The owner's connection works: the workspace answers as ~ and the accounts page lists the accounts.
  await nav(page, 'Accounts');
  await seen(page.getByRole('button', {name: S.aliceEmail}));
  // No connection attempt of this tab was refused.
  const refused = consoleLogs.get(page).lines.filter(l => /WebSocket connection .* failed/.test(l));
  assert(!refused.length, `the owner socket was refused: ${refused.join('; ')}`);
  await nav(page, 'Workspace');
  await chooseIdentity(page, S.alice);
  await gone(page.locator('.v2-switcher.owner'));
  assert(await identityLabel(page) === 'Alice', 'back to the normal identity');
}

async function treeAndCreate() {
  const {page} = S.A;
  await nav(page, 'Workspace');
  // The context menu of the workspace.
  await treeRow(page, 'Workspace').click({button: 'right'});
  for (const label of ['New team', 'New app', 'New user', 'Open']) await seen(page.locator('.v2-menu').getByRole('menuitem', {name: label, exact: true}));
  await until(async () => page.locator('.v2-menu').getByRole('menuitem', {name: 'New team'}).isEnabled(), 'New team is enabled for Alice');
  await page.locator('.v2-menu').getByRole('menuitem', {name: 'New team', exact: true}).click();

  // A TEAM with Local administration: its home directory is created first, then the node with a home key.
  const dialog = page.locator('dialog.v2-dialog');
  await seen(dialog.getByRole('heading', {name: /New team in/}));
  await dialog.getByLabel('Name').fill('Research Lab');
  await dialog.getByLabel('Template').selectOption('localAdmin');
  await until(async () => (await dialog.getByLabel('Parent directory of home').inputValue()) === '/workspace', 'the home parent defaults to HOME');
  await dialog.getByRole('button', {name: 'Create'}).click();
  await seen(page.locator('.v2-node h1', {hasText: 'Research Lab'}));
  S.research = page.url().split('/node/')[1];
  const files = pcall(S.research, '$.files.get').files;
  assert(files.keys?.home?.path === '/research-lab' && files.keys.home.origin === '..' && files.keys.home.access === 'RW', `the home key: ${JSON.stringify(files)}`);
  const env = pcall(S.research, '$.env.state').vars;
  assert(env.HOME === '/workspace/research-lab', `HOME of the team: ${env.HOME}`);
  assert(sh('test -d /workspace/research-lab && echo yes').trim() === 'yes', 'the home directory exists');

  // A TEAM with Full access for membership later.
  await (await menuItem(page, 'Workspace', 'New team')).click();
  await dialog.getByLabel('Name').fill('Guests');
  await dialog.getByRole('button', {name: 'Create'}).click();
  await seen(page.locator('.v2-node h1', {hasText: 'Guests'}));
  S.guests = page.url().split('/node/')[1];
  assert(pcall(S.guests, '$.permissions.get').permissions === null, 'Full access leaves the team unrestricted');

  // An APP (Isolated) in the team: it starts unconfigured.
  await (await menuItem(page, 'Research Lab', 'New app')).click();
  await seen(dialog.getByRole('heading', {name: 'New app in Research Lab'}));
  await dialog.getByLabel('Name').fill('Greeter');
  await dialog.getByLabel('Template').selectOption('isolated');
  await dialog.getByRole('button', {name: 'Create'}).click();
  await seen(page.locator('.v2-node h1', {hasText: 'Greeter'}));
  S.app = page.url().split('/node/')[1];
  assert(JSON.stringify(pcall(S.app, '$.permissions.get').permissions) === '[]', 'Isolated grants nothing');
  assert(pcall(S.app, '$.lifecycle.get').status === 'unconfigured', 'a new APP is unconfigured');

  // A USER for a new email: the popup creates the account after a confirmation.
  await (await menuItem(page, 'Research Lab', 'New user')).click();
  await dialog.getByLabel('Name').fill('Bob');
  await dialog.getByLabel('Template').selectOption('full');
  await dialog.getByLabel('Account (ID or email)').fill(S.bobEmail);
  page.answers.push(true);
  await dialog.getByRole('button', {name: 'Create'}).click();
  await seen(page.locator('.v2-node h1', {hasText: 'Bob'}));
  assert(page.dialogs.some(d => d.includes(`Create an account for ${S.bobEmail}`)), 'the popup asks before creating an account');
  S.bob = page.url().split('/node/')[1];
  S.bobAccount = pcall(S.bob, '$.node.get').account;
  assert(pcall('~', '$.accounts.get', {account: S.bobAccount}).email === S.bobEmail, 'Bob has a new account');

  // Bob signs in in a second browser context.
  const B = S.B = await newPanel('bob');
  await signInWithLink(B, S.bobEmail);
  await seen(B.page.locator('.v2-tree'));
  assert(await identityLabel(B.page) === 'Bob', 'Bob acts as his only USER');

  // A popup opened without the right shows the error before any input: Bob's menu was checked while he could create
  // in the team; then his right goes away before he picks the item.
  await nav(B.page, 'Workspace');
  const item = await menuItem(B.page, 'Research Lab', 'New app');
  await until(() => item.isEnabled(), 'Bob may create in the team');
  pcall(S.bob, '$.permissions.set', {permissions: []});
  await item.click();
  const bDialog = B.page.locator('dialog.v2-dialog');
  await seen(bDialog.getByText('You are not allowed to create a app here.'));
  assert(await bDialog.getByLabel('Name').count() === 0, 'no input is offered without the right');
  await bDialog.getByRole('button', {name: 'Close'}).click();
  pcall(S.bob, '$.permissions.set', {permissions: null});
  // Without the right on the workspace, its New team item is disabled.
  await nav(B.page, 'Workspace');
  const wsTeam = await menuItem(B.page, 'Workspace', 'New team').catch(() => null);
  if (wsTeam) await until(async () => !(await wsTeam.isEnabled()), 'New team on the workspace is disabled for Bob');
}

async function nodeTabs() {
  const {page} = S.A;
  // Access: save rules, then a conflict with a change made elsewhere.
  await openNode(page, 'Guests');
  await tab(page, 'Access');
  await setJson(page, 'permissions', [{node: './**', methods: true, events: true, discover: true}]);
  await page.locator('.v2-json').getByRole('button', {name: 'Save'}).click();
  await seen(panelStatus(page).filter({hasText: 'Saved.'}));
  assert(pcall(S.guests, '$.permissions.get').permissions?.[0]?.node === './**', 'the rules were saved');
  await setJson(page, 'permissions', [{node: './**', methods: true}]);
  pcall(S.guests, '$.permissions.set', {permissions: null});
  await seen(page.getByText('Changed elsewhere while you were editing.'));
  await page.locator('.v2-json').getByRole('button', {name: 'Save'}).click();
  await seen(panelStatus(page).filter({hasText: 'Changed elsewhere. Reload to see the current value.'}));
  assert(pcall(S.guests, '$.permissions.get').permissions === null, 'the stale save was refused');
  await page.getByRole('alert').getByRole('button', {name: 'Reload'}).click();
  await until(async () => (await page.getByLabel('permissions', {exact: true}).inputValue()).trim() === 'null', 'reload shows the current rules');

  // Files of the team: the home key and its effective access; a rule naming an unreceived key warns.
  await openNode(page, 'Research Lab');
  await tab(page, 'Files');
  await seen(page.getByRole('cell', {name: '/workspace/research-lab', exact: true}));
  const current = JSON.parse(await page.getByLabel('files', {exact: true}).inputValue());
  assert(current.keys.home, 'the editor shows the home key');
  current.open = [{origin: '~', key: 'archive', action: 'open'}];
  await setJson(page, 'files', current);
  await page.locator('.v2-json').getByRole('button', {name: 'Save'}).click();
  await seen(panelStatus(page).filter({hasText: 'Saved.'}));
  await seen(page.locator('.v2-warnings', {hasText: 'Open rule 0 names key archive, which this node does not receive.'}));
  current.open = [];
  await setJson(page, 'files', current);
  await page.locator('.v2-json').getByRole('button', {name: 'Save'}).click();
  await gone(page.locator('.v2-warnings'));

  // Environment: an own variable appears among the effective ones.
  await tab(page, 'Environment');
  const env = JSON.parse(await page.getByLabel('env', {exact: true}).inputValue());
  env.vars = {...env.vars, GREETING: 'hello from e2e'};
  await setJson(page, 'env', env);
  await page.locator('.v2-json').getByRole('button', {name: 'Save'}).click();
  await seen(page.getByRole('cell', {name: 'hello from e2e'}));

  // Limits.
  await tab(page, 'Limits');
  await setJson(page, 'limits', {memory: 512 * 1024 * 1024, processes: 128});
  await page.locator('.v2-json').getByRole('button', {name: 'Save'}).click();
  await seen(panelStatus(page).filter({hasText: 'Saved.'}));
  assert(pcall(S.research, '$.limits.get').limits.memory === 512 * 1024 * 1024, 'the limits were saved');

  // Members: pick Bob by name; Bob's Memberships list the group.
  await openNode(page, 'Guests');
  await tab(page, 'Members');
  await page.getByLabel('Find a node').fill('Bo');
  await page.locator('.v2-suggestions').getByRole('button', {name: 'Bob', exact: true}).click();
  await seen(page.locator('[role="tabpanel"] > ul > li').getByRole('link', {name: 'Bob'}));
  assert(pcall(S.guests, '$.members.get').members.includes(S.bob), 'Bob is a member');
  // An unknown ID is an error.
  await page.getByLabel('Find a node').fill('00000000-0000-4000-8000-000000000000');
  await page.getByRole('button', {name: 'Add member'}).click();
  await until(async () => ((await page.locator('[role="tabpanel"] form [role="status"]').textContent()) ?? '').length > 0, 'an unknown member is refused');
  await openNode(page, 'Bob');
  await tab(page, 'Memberships');
  await seen(page.locator('[role="tabpanel"]').getByRole('link', {name: 'Guests'}));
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
  await openNode(page, 'Greeter');
  await tab(page, 'App');
  const manifest = {
    handlers: {
      greet: {run: {command: '/bin/sh', args: ['-c', 'printf "Hello, %s" "$1"', 'sh', '{{input.name}}'], stdout: 'text'}},
      web: {run: {command: '/usr/bin/python3', args: ['-c', HTTP_SERVER]}, persistent: true, autorun: true, http: true},
    },
    features: {
      'hello.greet': {type: 'method', handler: 'greet', description: 'Greet someone.',
        schema: {input: {type: 'object', required: ['name'], properties: {name: {type: 'string', default: 'e2e'}}}}},
    },
  };
  await setJson(page, 'manifest', manifest);
  await page.getByRole('button', {name: 'Configure'}).click();
  await seen(page.getByText('Configured.'));
  await seen(page.locator('[role="tabpanel"] strong', {hasText: 'stopped'}));
  await page.getByRole('button', {name: 'Start', exact: true}).click();
  await seen(page.locator('[role="tabpanel"] strong', {hasText: 'running'}));

  // The method's form: the input starts from the schema.
  const method = page.locator('details', {has: page.locator('summary code', {hasText: 'hello.greet'})});
  await seen(method);
  await method.locator('summary').click();
  const input = method.getByLabel('hello.greet input');
  await until(async () => JSON.parse(await input.inputValue()).name === 'e2e', 'the input starts from the schema default');
  await input.fill('{"name": "Ann"}');
  await method.getByRole('button', {name: 'Call'}).click();
  await seen(method.locator('pre', {hasText: '"Hello, Ann"'}));

  // HTTP: the http permit publishes it on its own host.
  await seen(page.getByText('Not published.'));
  await tab(page, 'Access');
  await setJson(page, 'permissions', [{http: true}]);
  await page.locator('.v2-json').getByRole('button', {name: 'Save'}).click();
  await seen(panelStatus(page).filter({hasText: 'Saved.'}));
  await tab(page, 'App');
  const link = page.getByRole('link', {name: /pappai-app-/});
  await seen(link);
  const url = await link.getAttribute('href');
  assert(url === `http://pappai-app-${S.app}.localhost:${S.port}/`, `the public address: ${url}`);
  const site = await S.A.context.newPage();
  track(site, 'app-site');
  await site.goto(url);
  await seen(site.getByRole('heading', {name: 'Hello from the Greeter app'}));
  await site.close();
}

async function leaseScenario() {
  const {page} = S.A;
  const B = S.B;
  // Alice lends her rights to Bob.
  await nav(page, 'Workspace');
  await (await menuItem(page, 'Alice', 'New lease')).click();
  const dialog = page.locator('dialog.v2-dialog');
  await seen(dialog.getByRole('heading', {name: 'New lease in Alice'}));
  await dialog.getByLabel('Name').fill('Alice for Bob');
  await dialog.getByLabel('Template').selectOption('full');
  await dialog.getByLabel('Holders (node IDs)').fill(S.bob);
  await dialog.getByRole('button', {name: 'Create'}).click();
  await seen(page.locator('.v2-node h1', {hasText: 'Alice for Bob'}));
  S.lease = page.url().split('/node/')[1];

  // Bob sees it under his USER in the switcher and acts through it.
  await B.page.reload();
  await seen(B.page.locator('.v2-switcher'));
  const option = switcher(B.page).locator(`option[value="${S.lease}"]`);
  await until(async () => (await option.count()) === 1, 'the lease is in Bob\'s switcher');
  assert((await option.textContent()).includes('↳ Alice for Bob'), 'the lease is listed under Bob');
  await chooseIdentity(B.page, S.lease);
  await nav(B.page, 'Files');
  await seen(B.page.getByRole('heading', {name: 'Files'}));
  await seen(B.page.locator('.v2-listing table'));
  // A lease has no account: no account pages.
  assert(await B.page.locator('.v2-nav').getByRole('link', {name: 'Account', exact: true}).count() === 0, 'no Account link through a lease');
  await B.page.goto(`${ORIGIN}/account`);
  await seen(B.page.getByText('This tab acts through a lease, which has no account.'));

  // Alice suspends it: Bob's tab loses the identity, and the switcher greys the lease with its reason.
  await openNode(page, 'Alice for Bob');
  await tab(page, 'Lease');
  await page.getByRole('button', {name: 'Suspend'}).click();
  await seen(page.getByRole('button', {name: 'Resume'}));
  const choose = B.page.locator('.v2-choose');
  await seen(choose.getByText('That identity is no longer available. Choose another.'));
  const stale = choose.getByRole('button', {name: '↳ Alice for Bob (suspended)'});
  await seen(stale);
  assert(await stale.isDisabled(), 'the suspended lease cannot be chosen');
  await choose.getByRole('button', {name: 'Bob', exact: true}).click();
  await seen(B.page.locator('.v2-switcher'));
  await until(async () => (await option.textContent()).includes('(suspended)') && await option.isDisabled(), 'the suspended lease is greyed with its reason');
  assert((await option.evaluate(o => o.className)).includes('inactive'), 'the suspended lease is shown inactive');
  // Resuming it updates Bob's switcher without a reload.
  await page.getByRole('button', {name: 'Resume'}).click();
  await until(async () => !(await option.textContent()).includes('(suspended)') && !(await option.isDisabled()), 'the resumed lease is active again in Bob\'s switcher');

  // Alice closes it: it leaves Bob's switcher.
  page.answers.push(true);
  await page.getByRole('button', {name: 'Close lease'}).click();
  await until(() => { try { pcall(S.lease, '$.node.get'); return false; } catch { return true; } }, 'the lease is gone');
  await until(async () => (await option.count()) === 0, 'the revoked lease left Bob\'s switcher');
}

async function filesScenario() {
  const {page} = S.A;
  sh(`mkdir -p /workspace/e2e/sub /workspace/e2e-shared && printf one > /workspace/e2e/a.txt && printf two > /workspace/e2e/sub/a.txt
mkdir -p /workspace/e2e/many && cd /workspace/e2e/many && i=0 && while [ $i -lt 400 ]; do printf "$i" > f$i.txt; i=$((i+1)); done`);
  // A second key of Alice's own over /workspace/e2e-shared.
  const files = pcall(S.alice, '$.files.get');
  pcall(S.alice, '$.files.set', {files: {...files.files, keys: {shared: {origin: '~', key: 'workspace', path: '/e2e-shared', access: 'RW'}}}, baseVersion: files.version});

  await nav(page, 'Files');
  const open = async dir => {
    await page.getByLabel('Path').fill(dir);
    await page.getByRole('button', {name: 'Open', exact: true}).click();
    await until(async () => (await page.getByLabel('Path').inputValue()) === dir, `opened ${dir}`);
    await seen(page.locator('.v2-listing table, .v2-listing p'));
  };
  const row = name => page.locator('.v2-listing tr', {has: page.getByRole('cell', {name, exact: true})});
  const select = async (...names) => {
    const all = page.getByLabel('Select all');
    if (await all.isChecked()) await all.uncheck();
    // The selection outlives a batch that did not touch this folder: start from none.
    const checked = page.locator('.v2-listing input[aria-label^="Select "]:checked');
    while (await checked.count()) await checked.first().uncheck();
    for (const n of names) await page.getByLabel(`Select ${n}`, {exact: true}).check(); };
  const bar = page.getByRole('region', {name: 'Operations'});
  const barSays = (text, timeout) => seen(bar.locator('[role="status"]', {hasText: text}), timeout);
  const dismiss = async () => { if (await bar.getByRole('button', {name: 'Dismiss'}).isVisible()) await bar.getByRole('button', {name: 'Dismiss'}).click(); };

  // Upload files and a folder through the inputs.
  const up = path.join(TMP, 'upload');
  mkdirSync(path.join(up, 'folder', 'inner'), {recursive: true});
  writeFileSync(path.join(up, 'up1.txt'), 'uploaded one');
  writeFileSync(path.join(up, 'up2.txt'), 'uploaded two');
  writeFileSync(path.join(up, 'folder', 'f.txt'), 'in folder');
  writeFileSync(path.join(up, 'folder', 'inner', 'g.txt'), 'in inner');
  await open('/workspace/e2e');
  await page.getByLabel('Upload files').setInputFiles([path.join(up, 'up1.txt'), path.join(up, 'up2.txt')]);
  await barSays('Uploaded 2');
  await seen(row('up1.txt'));
  await dismiss();
  await page.getByLabel('Upload a folder').setInputFiles(path.join(up, 'folder'));
  await barSays('Uploaded 2');
  await seen(page.getByRole('button', {name: '📁 folder'}));
  assert(sh('cat /workspace/e2e/folder/inner/g.txt') === 'in inner', 'the folder was uploaded with its subfolder');
  await dismiss();
  // A file dropped from the computer.
  await page.locator('.v2-listing').evaluate(el => {
    const dt = new DataTransfer();
    dt.items.add(new File(['dropped'], 'dropped.txt', {type: 'text/plain'}));
    for (const type of ['dragover', 'drop']) el.dispatchEvent(new DragEvent(type, {dataTransfer: dt, bubbles: true, cancelable: true}));
  });
  await barSays('Uploaded 1');
  await seen(row('dropped.txt'));
  await dismiss();

  // Move with a conflict: one dialog, keep both.
  await select('a.txt');
  page.answers.push('/workspace/e2e/sub');
  await page.getByRole('button', {name: 'Move to…'}).click();
  const conflicts = page.locator('dialog.v2-conflicts');
  await seen(conflicts.getByRole('heading', {name: '1 item(s) already exist'}));
  await conflicts.getByLabel('For all').selectOption('keep-both');
  await conflicts.getByRole('button', {name: 'Start'}).click();
  await barSays('Moved 1');
  await gone(row('a.txt'));
  assert(sh('cat "/workspace/e2e/sub/a (2).txt"; printf /; cat /workspace/e2e/sub/a.txt') === 'one/two', 'keep both kept the existing file and renamed the moved one');
  await dismiss();

  // Copy across keys.
  await select('up1.txt', 'up2.txt');
  page.answers.push('/workspace/e2e-shared');
  await page.getByRole('button', {name: 'Copy to…'}).click();
  await barSays('Copied 2');
  assert(sh('cat /workspace/e2e-shared/up1.txt') === 'uploaded one', 'copied into the other key');
  await dismiss();

  // Delete.
  await select('dropped.txt');
  page.answers.push(true);
  await page.getByRole('button', {name: 'Delete', exact: true}).click();
  await barSays('Deleted 1');
  await gone(row('dropped.txt'));
  await dismiss();

  // Download a file and a zip.
  let download = page.waitForEvent('download');
  await page.getByRole('link', {name: 'up2.txt', exact: true}).click();
  let d = await download;
  assert(readFileSync(await d.path(), 'utf8') === 'uploaded two', 'the downloaded file');
  await select('up1.txt', 'up2.txt');
  download = page.waitForEvent('download');
  await page.getByRole('button', {name: 'Download as zip'}).click();
  d = await download;
  const zip = readFileSync(await d.path());
  assert(zip.subarray(0, 2).toString() === 'PK' && zip.includes('up1.txt') && zip.includes('uploaded two'), 'the zip holds both files');
  await page.getByLabel('Select all').uncheck().catch(() => {});

  // A long batch: cancel it.
  await open('/workspace/e2e/many');
  await page.getByLabel('Select all').check();
  page.answers.push('/workspace/e2e-shared');
  await page.getByRole('button', {name: 'Copy to…'}).click();
  await barSays(/Copying \d+ of 400/);
  await bar.getByRole('button', {name: 'Cancel'}).click();
  await barSays(/^Cancelled · copied \d+/);
  const copied = Number(sh('ls /workspace/e2e-shared | grep -c "^f"').trim());
  assert(copied > 0 && copied < 400, `the cancelled batch stopped early (${copied} copied)`);
  await dismiss();

  // A long batch and a reload: the tab attaches to it again.
  await page.getByLabel('Select all').check();
  page.answers.push('/workspace/e2e-shared');
  await page.getByRole('button', {name: 'Copy to…'}).click();
  // The files the cancelled batch copied already exist: one dialog, replace them.
  const conflictDialog = page.locator('dialog.v2-conflicts');
  await seen(conflictDialog);
  await conflictDialog.getByLabel('For all').selectOption('replace');
  await conflictDialog.getByRole('button', {name: 'Start'}).click();
  await barSays(/Copying \d+ of 400/);
  await page.reload();
  await seen(page.getByRole('heading', {name: 'Files'}));
  await seen(bar.locator('[role="status"]', {hasText: /Copying \d+ of 400|Copied \d+/}));
  await barSays(/Copied \d+|Cancelled/, 120_000);
}

async function terminalScenario() {
  const {page} = S.A;
  await nav(page, 'Terminal');
  await seen(page.getByText('Terminal as'));
  const rows = page.locator('.xterm-rows');
  await seen(rows);
  await until(async () => (await page.locator('.v2-terminal p').textContent()).trim() === 'Terminal as Alice', 'the terminal connected as Alice');
  await page.locator('.xterm').click();
  await page.keyboard.type('echo e2e-$((6*7))\n');
  await until(async () => (await rows.innerText()).includes('e2e-42'), 'echo printed its output');
  await page.keyboard.type('stty size\n');
  const size = async () => { const m = [...(await rows.innerText()).matchAll(/^(\d+) (\d+)\s*$/gm)]; return m.at(-1)?.slice(1).join(' '); };
  const before = await until(size, 'stty size printed');
  await page.setViewportSize({width: 900, height: 600});
  await sleep(500);
  await page.keyboard.type('clear; stty size\n');
  await until(async () => { const s = await size(); return s && s !== before; }, `the terminal was resized from ${before}`);
  await page.keyboard.type('exit\n');
  await seen(page.getByText('Process exited with status 0'));
  await page.setViewportSize({width: 1280, height: 900});
}

async function accountsScenario() {
  const {page} = S.A;
  await nav(page, 'Accounts');
  await seen(page.getByRole('heading', {name: 'Accounts'}));
  await page.getByLabel('Search accounts').fill('bob@');
  const rows = page.locator('table tbody tr');
  await until(async () => (await rows.count()) === 1 && (await rows.first().textContent()).includes(S.bobEmail), 'the search finds only Bob');
  assert((await rows.first().textContent()).includes('last signed in'), 'Bob\'s last sign-in is shown');
  await rows.first().getByRole('button', {name: S.bobEmail}).click();
  const card = page.locator('article.v2-form');
  await seen(card.getByRole('heading', {name: S.bobEmail}));
  await seen(card.getByText(S.bobAccount));
  await seen(card.getByText(/last signed in/));
  await seen(card.locator('ul').getByRole('link', {name: 'Bob'}));
  await page.getByLabel('Search accounts').fill('alice');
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
  const host = page.locator('h1 .v2-host');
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
  await page.goto(ORIGIN);
  await seen(page.locator('.v2-tree'));
  await seen(treeRow(page, 'E2E Client'));
  await openNode(page, 'E2E Client');
  await tab(page, 'Lease');
  await seen(page.getByText('for an application at'));
  await seen(page.locator('strong', {hasText: 'client.e2e.test'}));
}

// ---- main ----

let exitCode = 0;
try {
  await setup();
  const all = [['sign-in', signInAndPasskeys, []], ['owner', ownerElevation, ['sign-in']], ['create', treeAndCreate, ['sign-in']],
    ['tabs', nodeTabs, ['create']], ['app', appScenario, ['create']], ['lease', leaseScenario, ['create']], ['files', filesScenario, ['sign-in']],
    ['terminal', terminalScenario, ['sign-in']], ['accounts', accountsScenario, ['create']], ['connect', connectScenario, ['sign-in']]];
  // PAPPAI_E2E_ONLY also runs the scenarios the chosen ones need.
  for (const [name, , needs] of [...all].reverse()) if (ONLY?.has(name)) for (const n of needs) ONLY.add(n);
  for (const [name, fn, needs] of all) await scenario(name, fn, needs);
} catch (e) {
  log(`setup failed: ${e.stack ?? e.message}`);
  const files = await saveFailure('setup').catch(() => []);
  results.push({name: 'setup', status: 'fail', error: e, files});
} finally {
  if (results.some(r => r.status === 'fail') && !KEEP) {
    try { writeFileSync(path.join(ARTIFACTS, 'controller.log'), docker('logs', RUN)); log(`controller log: ${path.join(ARTIFACTS, 'controller.log')}`); } catch {}
  }
  await cleanup();
  console.log('\nResults:');
  for (const r of results) console.log(`  ${r.status.toUpperCase().padEnd(7)} ${r.name}${r.ms ? ` (${(r.ms / 1000).toFixed(1)} s)` : ''}${r.error ? ` — ${r.error.message.split('\n')[0]}` : ''}`);
  exitCode = results.some(r => r.status === 'fail') ? 1 : 0;
}
process.exit(exitCode);
