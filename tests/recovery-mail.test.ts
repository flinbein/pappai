import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAuth, issueCode } from '../src/auth.ts';
import { Store } from '../src/store.ts';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

test('mail recovery sends only to the stored address, enforces permissions and leaves operator-issued OTP valid',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=new Store(db);
  const user=store.create('~','user',{name:'member',email:'member@example.test',permissions:[
    {node:'.',methods:['$.user.recovery.send','$.user.passkeys.create']}
  ]});
  const deliveries:string[]=[];
  const auth=createAuth(db,'https://workspace.example.test',async (to,accounts)=>{
    assert.equal(to,user.email);
    assert.equal(accounts.length,1);
    const url = new URL(accounts[0].url);
    assert.equal(url.origin,'https://workspace.example.test');
    assert.equal(url.pathname,'/');
    deliveries.push(url.searchParams.get('otp')!);
  });
  const local=issueCode(db,user.id);
  await auth.requestMail(user.id,user.id);
  assert.equal(deliveries.length,1);
  assert.ok(db.prepare('SELECT 1 FROM enrollment_tokens WHERE hash=?').get(createHash('sha256').update(local).digest('hex')));
  await assert.rejects(auth.requestMail(user.id,user.id),/rate limit/);
  const other=store.create('~','user',{name:'other',email:'other@example.test',permissions:[]});
  await assert.rejects(auth.requestMail(other.id,user.id),/Permission denied/);
  assert.equal(deliveries.length,1);
  await auth.close();
});

test('existing recovery attempts migrate to the address quota, and failed deliveries retain their attempt', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const email = 'shared@example.test';
  const users = ['Old', 'New'].map(name => store.create('~', 'user', {
    name, email, permissions:[{node:'.',methods:'$.user.recovery.send'}],
  }));
  db.exec('CREATE TABLE recovery_requests(user_id TEXT NOT NULL, at INTEGER NOT NULL)');
  db.prepare('INSERT INTO recovery_requests VALUES(?,?)').run(users[0].id,Date.now());
  let attempts = 0;
  const auth = createAuth(db, 'https://workspace.example.test', async () => {
    attempts++;
    throw new Error('test SMTP failure');
  });
  const send = () => auth.requestMail(users[1].id, users[1].id);
  await assert.rejects(send(), /rate limit/);
  assert.equal(attempts, 0);

  db.exec(`UPDATE recovery_address_requests SET at=at-${11*60_000}`);
  await assert.rejects(send(), /could not be delivered/);
  assert.equal(db.prepare('SELECT count(*) AS total FROM email_tokens').get()?.total, 0);
  assert.equal(db.prepare('SELECT count(*) AS total FROM recovery_principals').get()?.total, 0);
  await assert.rejects(send(), /rate limit/);
  assert.equal(attempts, 1);
  await auth.close();
});

test('public recovery batches eligible USERs and shares the normalized address quota with targeted recovery', async () => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  let auth: ReturnType<typeof createAuth>;
  const server = createServer(async (req, res) => {
    if (!await auth.handle(req, res, req.url!)) res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://localhost:' + address.port;
  const deliveries: Parameters<typeof import('../src/recovery-mail.ts').sendRecoveryMail>[] = [];
  auth = createAuth(db, origin, async (...delivery) => { deliveries.push(delivery); });
  const email = 'shared@example.test';
  const minute = 60_000;
  const eligibility = (create = true) => [{
    node:'.', methods:create ? ['$.user.recovery.send','$.user.passkeys.create'] : ['$.user.recovery.send'],
  }];
  const post = (path: string, value: object) => fetch(origin + path, {
    method:'POST', headers:{Origin:origin, 'Content-Type':'application/json'}, body:JSON.stringify(value),
  });
  const recover = async (address: string) => {
    const result = await post('/auth/recover', {email:address});
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {accepted:true});
    await auth.close();
  };
  try {
    const accounts = ['One', 'Two', 'Denied'].map(name => {
      const team = store.create('~', 'team', {name, permissions:null});
      return store.create(team.id, 'user', {name:'Member ' + name, email, permissions:eligibility(name !== 'Denied')});
    });
    const [one, two] = accounts;
    await recover('unknown@example.test');
    await recover('invalid');
    assert.equal(deliveries.length, 0);
    await recover(' SHARED@EXAMPLE.TEST ');
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0][0], email);
    const links = deliveries[0][1].sort((a,b) => a.team.localeCompare(b.team));
    assert.deepEqual(links.map(({name,team}) => [name,team]), [['Member One','One'],['Member Two','Two']]);
    assert.equal(db.prepare('SELECT count(*) AS total FROM recovery_address_requests').get()?.total, 1);
    assert.equal(db.prepare('SELECT count(*) AS total FROM recovery_requests').get()?.total, 2);

    await assert.rejects(auth.requestMail(accounts[2].id, accounts[2].id), /rate limit/);
    const codes = links.map(link => new URL(link.url).searchParams.get('otp'));
    assert.notEqual(codes[0], codes[1]);
    // Code selection continues to work after removal of the delivery address.
    db.prepare('UPDATE nodes SET email=NULL WHERE id=?').run(one.id);
    for (const [index, account] of [one,two].entries()) {
      const registered = await post('/auth/register/options', {email,code:codes[index]});
      assert.equal(registered.status, 200);
      assert.equal((await registered.json()).user.id, Buffer.from(account.id).toString('base64url'));
    }
    db.prepare('UPDATE nodes SET email=? WHERE id=?').run('changed@example.test',one.id);
    await assert.rejects(auth.requestMail(one.id,one.id), /rate limit/);

    db.exec(`UPDATE recovery_address_requests SET at=at-${11*minute}; UPDATE recovery_requests SET at=at-${11*minute}`);
    await auth.requestMail(two.id, two.id);
    await recover(email);
    assert.equal(deliveries.length, 2);

    db.exec(`UPDATE recovery_address_requests SET at=at-${11*minute}; UPDATE recovery_requests SET at=at-${11*minute}`);
    const addressHash = createHash('sha256').update(email).digest('hex');
    const addAddressAttempt = db.prepare('INSERT INTO recovery_address_requests VALUES(?,?)');
    for (let i=0; i<8; i++) addAddressAttempt.run(addressHash, Date.now()-(30+i)*minute);
    await recover(email);
    await assert.rejects(auth.requestMail(two.id, two.id), /rate limit/);
    assert.equal(deliveries.length, 2);
  } finally {
    await auth.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
