import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { RegistrationResponseJSON, AuthenticationResponseJSON } from "@simplewebauthn/server";
import { Store, type NodeRecord, type PermissionContext } from "./store.ts";
import { sendRecoveryMail } from './recovery-mail.ts';

const minute = 60_000;
const day = 24 * 60 * minute;
const token = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function normalizeEmail(value: unknown): string | undefined {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email) ? email : undefined;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
function unauthorized(): never { throw new HttpError(401, "Invalid passkey or one-time code"); }

export function migrateAuth(db: DatabaseSync) {
  transaction(db, () => {
    const hasAddressQuota = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='recovery_address_requests'").get();
    db.exec(`
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      public_key BLOB NOT NULL, counter INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS web_sessions (
      hash TEXT PRIMARY KEY, key_id TEXT NOT NULL REFERENCES passkeys(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, idle_until INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_tokens (
      user_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS enrollment_grants (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS email_tokens(user_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE, hash TEXT UNIQUE NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS recovery_requests(user_id TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS recovery_times ON recovery_requests(user_id,at);
    CREATE TABLE IF NOT EXISTS recovery_address_requests(email_hash TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS recovery_address_times ON recovery_address_requests(email_hash,at);
    CREATE TABLE IF NOT EXISTS recovery_principals(hash TEXT PRIMARY KEY, actor TEXT NOT NULL, expires INTEGER NOT NULL, context TEXT);
    CREATE TRIGGER IF NOT EXISTS end_disabled_user_sessions AFTER UPDATE OF status ON nodes
    WHEN NEW.type='user' AND OLD.status='working' AND NEW.status!='working'
    BEGIN
      DELETE FROM web_sessions WHERE key_id IN (SELECT id FROM passkeys WHERE user_id=NEW.id);
    END;
    `);
    if (!db.prepare('PRAGMA table_info(recovery_principals)').all().some(row=>row.name==='context'))
      db.exec('ALTER TABLE recovery_principals ADD COLUMN context TEXT');
    if (!hasAddressQuota) {
      const recent = db.prepare('SELECT email, at FROM recovery_requests JOIN nodes ON nodes.id=user_id WHERE at>?').all(Date.now()-day);
      const insert = db.prepare('INSERT INTO recovery_address_requests VALUES(?,?)');
      for (const row of recent) {
        const email = normalizeEmail(row.email);
        if (email) insert.run(hash(email), row.at);
      }
    }
  });
}

// The external admin command holds a single transaction across identity reset and OTP issue.
export function issueCode(db: DatabaseSync, userId: string, reset = false) {
  if (reset) {
    db.prepare("DELETE FROM email_tokens WHERE user_id=?").run(userId);
    db.prepare("DELETE FROM passkeys WHERE user_id=?").run(userId);
    db.prepare("DELETE FROM enrollment_grants WHERE user_id=?").run(userId);
  }
  const code = token();
  db.prepare("INSERT OR REPLACE INTO enrollment_tokens VALUES(?,?,?)").run(userId,hash(code),Date.now()+10*minute);
  return code;
}

async function readJSON(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new HttpError(415,"Content-Type must be application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64*1024) throw new HttpError(413,"Request body too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error();
    return value;
  } catch { throw new HttpError(400,"Expected a JSON object"); }
}

function transaction<T>(db: DatabaseSync, body: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const result = body(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}

export function createAuth(db: DatabaseSync, publicOrigin: string, sendMail = sendRecoveryMail) {
  const store = new Store(db);
  migrateAuth(db);
  const site = new URL(publicOrigin);
  const secure = site.protocol === "https:";
  if (!secure && !(site.protocol === "http:" && site.hostname === "localhost")) throw new Error("Passkeys require HTTPS or http://localhost");
  const prefix = secure ? "__Host-pappai-" : "pappai-local-";
  type Ceremony = { kind:"login" | "register"; challenge:string; expires:number; grant?:string };
  const pending = new Map<string,Ceremony>();
  const deliveries = new Set<Promise<void>>();
  function accountLabel(user: NodeRecord) {
    const parent = user.parentId && store.get(user.parentId);
    return { name: user.name, team: parent ? parent.name : 'Workspace' };
  }
  type Recipient = { user: NodeRecord; actor: string; context?: PermissionContext };
  async function deliver(select: () => { email: string; recipients: Recipient[] }, targeted = false) {
    const batch = transaction(db, () => {
      const {email, recipients} = select();
      if (!recipients.length) return;
      const now = Date.now();
      db.prepare('DELETE FROM recovery_requests WHERE at<=?').run(now-day);
      db.prepare('DELETE FROM recovery_address_requests WHERE at<=?').run(now-day);
      db.prepare('DELETE FROM recovery_principals WHERE expires<=?').run(now);
      const underLimit = (stats: { total?: unknown; latest?: unknown }) =>
        Number(stats.total) < 10 && Number(stats.latest ?? -Infinity) <= now-10*minute;
      const addressHash = hash(email);
      const addressStats = db.prepare('SELECT count(*) AS total,max(at) AS latest FROM recovery_address_requests WHERE email_hash=?').get(addressHash)!;
      const userStats = db.prepare('SELECT count(*) AS total,max(at) AS latest FROM recovery_requests WHERE user_id=?');
      const eligible = recipients.filter(({user}) => underLimit(userStats.get(user.id)!));
      if (!eligible.length || !underLimit(addressStats)) {
        if (targeted) throw Error('Recovery email rate limit');
        return;
      }
      db.prepare('INSERT INTO recovery_address_requests VALUES(?,?)').run(addressHash, now);
      const accounts = eligible.map(({user, actor, context}) => {
        const code = token();
        const codeHash = hash(code);
        const expires = now+10*minute;
        db.prepare('INSERT INTO recovery_requests VALUES(?,?)').run(user.id,now);
        db.prepare('INSERT OR REPLACE INTO email_tokens VALUES(?,?,?)').run(user.id,codeHash,expires);
        db.prepare('INSERT INTO recovery_principals(hash,actor,expires,context) VALUES(?,?,?,?)')
          .run(codeHash,actor,expires,context ? JSON.stringify(context) : null);
        const url = new URL('/', site.origin);
        url.searchParams.set('otp', code);
        return { userId:user.id, codeHash, ...accountLabel(user), url:url.href };
      });
      return {email, accounts};
    });
    if (!batch) return;
    const {email,accounts} = batch;
    try { await sendMail(email, accounts.map(({name,team,url}) => ({name,team,url}))); }
    catch {
      transaction(db, () => {
        for (const {userId, codeHash} of accounts) {
          db.prepare('DELETE FROM email_tokens WHERE user_id=? AND hash=?').run(userId,codeHash);
          db.prepare('DELETE FROM recovery_principals WHERE hash=?').run(codeHash);
          db.prepare('UPDATE nodes SET lastIssue=? WHERE id=?').run('Recovery email could not be delivered',userId);
        }
      });
      throw Error('Recovery email could not be delivered');
    }
  }
  function requestMail(actor:string,userId:string,context?:PermissionContext) {
    const task=deliver(() => {
      const user = store.get(userId);
      const email = user?.type === 'user' && normalizeEmail(user.email);
      if (!email || !(context ? store.contextAllows(actor,context,userId,'methods','$.user.recovery.send',{}) :
        store.allowsRecovery(actor,userId,'$.user.recovery.send'))) throw Error('Permission denied');
      return {email,recipients:[{user,actor,context}]};
    }, true);
    deliveries.add(task);
    task.then(()=>deliveries.delete(task),()=>deliveries.delete(task));
    return task;
  }
  function cookie(req: IncomingMessage, name: string) {
    const key = prefix + name + "=";
    return req.headers.cookie?.split(";").map(part=>part.trim()).find(part=>part.startsWith(key))?.slice(key.length) ?? "";
  }
  function setCookie(res: ServerResponse, name: string, value: string, seconds: number) {
    res.appendHeader("Set-Cookie",`${prefix}${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? "; Secure" : ""}`);
  }
  function challenge(req: IncomingMessage, res: ServerResponse, kind: Ceremony["kind"], value: string, grant?: string) {
    const now = Date.now();
    for (const [id, flow] of pending) {
      if (flow.expires > now) break;
      pending.delete(id);
    }
    pending.delete(cookie(req,"flow"));
    if (pending.size >= 4096) throw new HttpError(429,"Too many pending requests");
    const id = token();
    pending.set(id,{kind,challenge:value,grant,expires:now+5*minute});
    setCookie(res,"flow",id,300);
  }
  function take(req: IncomingMessage, kind: Ceremony["kind"]) {
    const id = cookie(req,"flow");
    const flow = pending.get(id);
    pending.delete(id);
    if (!flow || flow.kind !== kind || flow.expires <= Date.now()) unauthorized();
    return flow;
  }
  function grantUser(grant: string) {
    const row = db.prepare("SELECT user_id FROM enrollment_grants WHERE hash=? AND expires>?").get(grant,Date.now());
    return row ? String(row.user_id) : null;
  }
  function session(res: ServerResponse, keyId: string) {
    const sessionId = token();
    const now = Date.now();
    db.prepare("DELETE FROM web_sessions WHERE expires<=? OR idle_until<=?").run(now,now);
    db.prepare("INSERT INTO web_sessions VALUES (?,?,?,?)").run(hash(sessionId),keyId,now+30*day,now+day);
    setCookie(res,"session",sessionId,30*86400);
  }
  function authenticatedSession(req: IncomingMessage, touch: boolean, expectedBrowserSession?: string) {
    const id = cookie(req,"session");
    if (!id) return null;
    const now = Date.now();
    const sessionHash = hash(id);
    if (expectedBrowserSession !== undefined && browserSessionId(sessionHash) !== expectedBrowserSession) return null;
    const row = db.prepare("SELECT user_id FROM web_sessions JOIN passkeys ON key_id=passkeys.id WHERE hash=? AND expires>? AND idle_until>?").get(sessionHash,now,now);
    if (!row) return null;
    const userId = String(row.user_id);
    if (store.get(userId)?.status !== "working") return null;
    if (touch) db.prepare("UPDATE web_sessions SET idle_until=? WHERE hash=?").run(now+day,sessionHash);
    return {userId, sessionHash};
  }
  function browserSessionId(sessionHash: string) {
    return hash('pappai/browser-session/' + sessionHash);
  }
  function user(req: IncomingMessage, touch = true, expectedBrowserSession?: string): string | null {
    return authenticatedSession(req, touch, expectedBrowserSession)?.userId ?? null;
  }
  function browserIdentity(req: IncomingMessage) {
    const current = authenticatedSession(req, false);
    return current && {user: current.userId, browserSession: browserSessionId(current.sessionHash)};
  }
  async function route(req: IncomingMessage, res: ServerResponse, path: string) {
    if (req.method !== "POST") throw new HttpError(405,"This endpoint requires POST");
    if (req.headers.origin !== site.origin || req.headers.host?.toLowerCase() !== site.host) throw new HttpError(403,"Invalid request origin");
    const body = await readJSON(req);
    if (path === '/auth/recover') {
      // Schedule lookup after returning the same response to every address.
      const email=normalizeEmail(body.email);
      if (email) {
        const task=new Promise<void>(resolve=>setImmediate(resolve)).then(()=>deliver(()=>{
          const users = store.usersByEmail(email).filter(({id}) =>
            store.allowsRecovery(id,id,'$.user.recovery.send') &&
            store.allowsRecovery(id,id,'$.user.passkeys.create'));
          return {email,recipients:users.map(user=>({user,actor:user.id}))};
        })).catch(()=>{});
        deliveries.add(task);
        void task.then(()=>deliveries.delete(task));
      }
      return {accepted:true};
    }
    if (path === "/auth/register/options") {
      // Older clients can send an email field, but identity comes from the code or grant.
      if (body.email !== undefined && !normalizeEmail(body.email)) unauthorized();
      let grant = hash(cookie(req,"recovery"));
      let userId = grantUser(grant);
      if (body.code !== undefined && body.code !== '') {
        if (typeof body.code !== "string" || body.code.length !== 43) unauthorized();
        const recovery = token();
        grant = hash(recovery);
        userId = transaction(db,() => {
          const now=Date.now(), expires=now+30*minute, codeHash=hash(body.code);
          const operatorCode = db.prepare("DELETE FROM enrollment_tokens WHERE hash=? AND expires>? RETURNING user_id").get(codeHash,now);
          const consumed = operatorCode ?? db.prepare("DELETE FROM email_tokens WHERE hash=? AND expires>? RETURNING user_id").get(codeHash,now);
          if (!consumed) unauthorized();
          if (!operatorCode) {
            if (!db.prepare('INSERT INTO recovery_principals(hash,actor,expires,context) SELECT ?,actor,?,context FROM recovery_principals WHERE hash=? AND expires>?')
              .run(grant,expires,codeHash,now).changes) unauthorized();
            db.prepare('DELETE FROM recovery_principals WHERE hash=?').run(codeHash);
          }
          db.prepare("DELETE FROM enrollment_grants WHERE expires<=?").run(now);
          const selected = String(consumed.user_id);
          db.prepare("INSERT INTO enrollment_grants VALUES(?,?,?)").run(grant,selected,expires);
          return selected;
        });
        setCookie(res,"recovery",recovery,1800);
      }
      const target = userId ? store.get(userId) : undefined;
      if (target?.type !== 'user') unauthorized();
      const {name,team} = accountLabel(target);
      const options = await generateRegistrationOptions({
        rpName:"pappai",rpID:site.hostname,userID:new TextEncoder().encode(target.id),userName:target.id,userDisplayName:`${name} (${team})`,
        authenticatorSelection:{residentKey:"required",userVerification:"required"}, attestationType:"none",
      });
      challenge(req,res,"register",options.challenge,grant);
      return options;
    }
    if (path === "/auth/register/verify") {
      const flow = take(req,"register");
      const grant = hash(cookie(req,"recovery"));
      if (flow.grant !== grant || !grantUser(grant)) unauthorized();
      const verification = await verifyRegistrationResponse({
        response:body as RegistrationResponseJSON,expectedChallenge:flow.challenge,expectedOrigin:site.origin,
        expectedRPID:site.hostname,requireUserVerification:true,
      }).catch(unauthorized);
      if (!verification.verified || !verification.registrationInfo) unauthorized();
      const credential = verification.registrationInfo.credential;
      return transaction(db,() => {
        const userId = grantUser(grant);
        if (!userId || db.prepare("SELECT 1 FROM passkeys WHERE id=?").get(credential.id)) unauthorized();
        const principal=db.prepare('SELECT actor,context FROM recovery_principals WHERE hash=?').get(grant);
        if (principal) {
          const actor=String(principal.actor);
          let allowed=false;
          try {
            allowed=principal.context ? store.contextAllows(actor,JSON.parse(String(principal.context)),userId,'methods','$.user.passkeys.create',{}) :
              store.allowsRecovery(actor,userId,'$.user.passkeys.create');
          } catch { unauthorized(); }
          if (!allowed) unauthorized();
        }
        db.prepare("INSERT INTO passkeys VALUES(?,?,?,?)").run(credential.id,userId,credential.publicKey,credential.counter);
        db.prepare("DELETE FROM enrollment_grants WHERE hash=?").run(grant);
        setCookie(res,"recovery","",0);
        const working = store.get(userId)?.status === "working";
        if (working) session(res,credential.id);
        return {userId,authenticated:working};
      });
    }
    if (path === "/auth/login/options") {
      const options = await generateAuthenticationOptions({rpID:site.hostname,userVerification:"required"});
      challenge(req,res,"login",options.challenge);
      return options;
    }
    if (path === "/auth/login/verify") {
      const flow = take(req,"login");
      if (typeof body.id !== "string") unauthorized();
      const key = db.prepare("SELECT * FROM passkeys WHERE id=?").get(body.id);
      if (!key || body.response?.userHandle !== Buffer.from(String(key.user_id)).toString("base64url")) unauthorized();
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response:body as AuthenticationResponseJSON,expectedChallenge:flow.challenge,expectedOrigin:site.origin,expectedRPID:site.hostname,
        credential:{id:body.id, publicKey:key.public_key as Uint8Array<ArrayBuffer>, counter:Number(key.counter)},requireUserVerification:true,
      }).catch(unauthorized);
      if (!verified) unauthorized();
      return transaction(db,() => {
        if (store.get(String(key.user_id))?.status !== "working") unauthorized();
        const saved = db.prepare("UPDATE passkeys SET counter=? WHERE id=? AND counter=? AND public_key=?").run(authenticationInfo.newCounter,body.id,key.counter,key.public_key);
        if (!saved.changes) unauthorized();
        session(res,body.id);
        return {userId:String(key.user_id),authenticated:true};
      });
    }
    if (path === "/auth/logout") {
      db.prepare("DELETE FROM web_sessions WHERE hash=?").run(hash(cookie(req,"session")));
      setCookie(res,"session","",0);
      return {authenticated:false};
    }
    throw new HttpError(404,"Method not found");
  }
  async function handle(req: IncomingMessage,res: ServerResponse,pathname: string) {
    if (!['/auth/recover','/auth/register/options','/auth/register/verify','/auth/login/options',
      '/auth/login/verify','/auth/logout'].includes(pathname)) return false;
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Content-Type","application/json; charset=utf-8");
    try { res.end(JSON.stringify(await route(req,res,pathname))); }
    catch (error) {
      if (!(error instanceof HttpError)) console.error("Authorization request failed",error);
      res.statusCode = error instanceof HttpError ? error.status : 500;
      res.end(JSON.stringify({error:error instanceof HttpError ? error.message : "Internal server error"}));
    }
    return true;
  }
  function forgetUsers(ids:string[]) {
    for (const id of ids) {
      // Remove grants before their principal so they cannot be treated as admin-issued tokens.
      db.prepare('DELETE FROM enrollment_grants WHERE hash IN (SELECT hash FROM recovery_principals WHERE actor=?)').run(id);
      db.prepare('DELETE FROM email_tokens WHERE hash IN (SELECT hash FROM recovery_principals WHERE actor=?)').run(id);
      db.prepare(`DELETE FROM recovery_principals WHERE actor=? OR
        hash IN (SELECT hash FROM enrollment_grants WHERE user_id=?) OR
        hash IN (SELECT hash FROM email_tokens WHERE user_id=?)`).run(id,id,id);
      db.prepare('DELETE FROM recovery_requests WHERE user_id=?').run(id);
    }
  }
  return { handle, user, browserIdentity, requestMail, forgetUsers, close:()=>Promise.allSettled([...deliveries]) };
}
