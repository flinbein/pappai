import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';

// A software authenticator with a real P-256 key, a COSE key and "none" attestation (from the v1 tests).
export function authenticator(origin: string) {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const {x, y} = publicKey.export({format: 'jwk'}) as {x: string; y: string};
  const id = randomBytes(32);
  const hash = (s: Buffer | string) => createHash('sha256').update(s).digest();
  const rpHash = hash(new URL(origin).hostname);
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url')]);
  let counter = 0;
  return (challenge: string, registration: boolean, opts: {badSignature?: boolean} = {}) => {
    const client = Buffer.from(JSON.stringify({type: registration ? 'webauthn.create' : 'webauthn.get', challenge, origin, crossOrigin: false}));
    const flags = 1 | (registration ? 0x40 : 0) | 4;
    counter++;
    const header = Buffer.concat([rpHash, Buffer.from([flags]), Buffer.from([0, 0, 0, registration ? 0 : counter])]);
    const response: Record<string, unknown> = {clientDataJSON: client.toString('base64url')};
    if (registration) {
      const data = Buffer.concat([header, Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
      const attestation = Buffer.concat([Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'), Buffer.from([data.length]), data]);
      Object.assign(response, {attestationObject: attestation.toString('base64url'), transports: ['internal']});
    } else {
      const signature = sign('sha256', Buffer.concat([header, hash(client)]), privateKey);
      if (opts.badSignature) signature[signature.length - 1] ^= 1;
      Object.assign(response, {authenticatorData: header.toString('base64url'), signature: signature.toString('base64url')});
    }
    return {id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', response, clientExtensionResults: {}};
  };
}

// A browser-like client: keeps the session cookie and sends the configured Origin.
export async function client(server: Server, origin: string) {
  if (!server.listening) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  let cookie = '';
  const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, {method, headers: {origin, 'content-type': 'application/json', ...(cookie ? {cookie} : {}), ...headers}, body: body === undefined ? undefined : JSON.stringify(body)});
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await r.text();
    return {status: r.status, body: text ? JSON.parse(text) : null, setCookie: set};
  };
  return {req, base, get cookie() { return cookie; }, set cookie(v: string) { cookie = v; }};
}
