// The hosts of APPs' public HTTP: apps.host with {id} replaced by the node ID. Kept apart from the HTTP server to avoid import cycles.
import { authorize } from './authorize.ts';
import { hostTemplateId } from './config.ts';
import type { Context } from './context.ts';

// The APP ID named by a Host header, or null when the host is not an APP host.
export function appHostId(ctx: Context, host: string | undefined): string | null {
  const template = ctx.config?.apps?.host;
  return template && host ? hostTemplateId(template, host) : null;
}

// The public URL of an APP, or null when apps.host is not configured.
export function appUrl(ctx: Context, id: string): string | null {
  const template = ctx.config?.apps?.host;
  if (!template) return null;
  return `${new URL(ctx.config!.origin).protocol}//${template.replace('{id}', id)}/`;
}

export function httpAllowed(ctx: Context, id: string): boolean {
  const row = ctx.db.prepare("SELECT id FROM nodes WHERE id = ? AND type = 'app'").get(id);
  return !!row && authorize(ctx.tree.snapshot(), id, {type: 'http'}, {isReadOnly: () => false}) === 'allowed';
}
