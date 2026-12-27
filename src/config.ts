// Service configuration: one JSON file mounted read-only from outside the container. pappai never changes it.
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import { limitsSchema, type Limits } from './cgroups.ts';

export type Config = {
  origin: string;
  listen: {host: string; port: number};
  http?: {trustProxy?: boolean};
  paths: {data: string; sockets: string; tmp: string; web: string};
  smtp?: {host: string; port?: number; tls?: 'tls' | 'starttls'; user: string; password: string; from: string};
  limits?: Limits;
  apps?: {host: string};
};

export const DEFAULT_CONFIG_PATH = '/run/secrets/pappai';

export class ConfigError extends Error {}

// The panel origin: https:// and a host name (labels of letters, digits and inner hyphens) or http://localhost, an
// optional port and an optional trailing slash; no user, path, query or fragment. loadConfig normalizes it.
const LABEL = '[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ORIGIN = `^(https://${LABEL}(\\.${LABEL})*|http://localhost)(:[0-9]{1,5})?/?$`;
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['origin'],
  properties: {
    origin: {type: 'string', pattern: ORIGIN},
    listen: {
      type: 'object', additionalProperties: false, default: {},
      properties: {host: {type: 'string', minLength: 1, default: '0.0.0.0'}, port: {type: 'integer', minimum: 1, maximum: 65535, default: 8080}},
    },
    // trustProxy: the controller is reached only through a reverse proxy that appends the client address to
    // X-Forwarded-For; the last entry then keys the per-client quotas of the sign-in routes.
    http: {type: 'object', additionalProperties: false, properties: {trustProxy: {type: 'boolean'}}},
    paths: {
      type: 'object', additionalProperties: false, default: {},
      properties: {
        data: {type: 'string', pattern: '^/', default: '/var/lib/pappai'},
        sockets: {type: 'string', pattern: '^/', default: '/run/pappai-sockets'},
        tmp: {type: 'string', pattern: '^/', default: '/var/lib/pappai/tmp'},
        web: {type: 'string', pattern: '^/', default: '/run/pappai/web'},
      },
    },
    smtp: {
      type: 'object', additionalProperties: false, required: ['host', 'user', 'password', 'from'],
      properties: {
        host: {type: 'string', minLength: 1}, port: {type: 'integer', minimum: 1, maximum: 65535},
        tls: {enum: ['tls', 'starttls']}, user: {type: 'string'}, password: {type: 'string'}, from: {type: 'string', minLength: 3},
      },
    },
    limits: limitsSchema(),
    // The host of an APP's public HTTP: {id} in the first label stands for the APP's node ID.
    apps: {
      type: 'object', additionalProperties: false, required: ['host'],
      properties: {host: {type: 'string', pattern: '^[a-z0-9-]*\\{id\\}[a-z0-9-]*(\\.[a-z0-9-]+)+(:[0-9]+)?$'}},
    },
  },
};

// The APP ID a host names under an apps.host template, or null. A template without a port matches the host on the
// default ports too.
export function hostTemplateId(template: string, host: string): string | null {
  let h = host.toLowerCase();
  if (!/:[0-9]+$/.test(template)) h = h.replace(/:(80|443)$/, '');
  const [before, after] = template.split('{id}');
  if (h.length <= before.length + after.length || !h.startsWith(before) || !h.endsWith(after)) return null;
  const id = h.slice(before.length, h.length - after.length);
  return /^[a-z0-9][a-z0-9-]*$/.test(id) ? id : null;
}

const validate = new Ajv({strict: true, useDefaults: true, allErrors: false}).compile<Config>(schema);

export function loadConfig(path: string): {config: Config; warnings: string[]} {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e: any) {
    throw new ConfigError(`Cannot read the configuration file ${path}: ${e.code ?? e.message}`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch {
    throw new ConfigError(`The configuration file ${path} is not valid JSON`);
  }
  // Configurations of earlier versions may still limit /tmp, which is an ordinary directory now.
  const limits = (value as {limits?: {tmp?: unknown}} | null)?.limits;
  const oldTmp = typeof limits === 'object' && limits !== null && 'tmp' in limits;
  if (oldTmp) delete limits.tmp;
  if (!validate(value)) {
    const e = validate.errors![0];
    const where = e.keyword === 'additionalProperties' ? `${e.instancePath}/${(e.params as any).additionalProperty}` : e.instancePath || '/';
    throw new ConfigError(`Invalid configuration in ${path}: ${where} ${e.message}`);
  }
  // Lower-case host, no trailing slash, no default port: the form browsers send in Origin.
  let url: URL | undefined;
  try { url = new URL(value.origin); } catch { /* port out of range */ }
  if (!url || Number(url.port || 0) > 65535) throw new ConfigError(`Invalid configuration in ${path}: /origin is not a valid origin`);
  value.origin = url.origin;
  // A template that the panel host matches would turn the panel into an APP host.
  if (value.apps && hostTemplateId(value.apps.host, url.host) !== null)
    throw new ConfigError(`Invalid configuration in ${path}: /apps/host matches the panel host ${url.host}`);
  const warnings = value.smtp ? [] : ['SMTP is not configured. Emailed sign-in links are unavailable, so nobody can create a passkey.'];
  if (oldTmp) warnings.push('limits.tmp is ignored: /tmp is not limited any more. To bound it, put paths.tmp on a volume of its own.');
  return {config: value, warnings};
}
