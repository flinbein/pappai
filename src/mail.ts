// Outgoing mail: SMTP from the configuration, or ctx.mail when set (tests, other transports).
import nodemailer from 'nodemailer';
import type { Context } from './context.ts';
import { PappaiError } from './protocol.ts';

export type Mail = {to: string; subject: string; text: string};

export function mailer(ctx: Context): ((m: Mail) => Promise<void>) | undefined {
  if (ctx.mail) return ctx.mail;
  const smtp = ctx.config?.smtp;
  if (!smtp) return undefined;
  const transport = nodemailer.createTransport({host: smtp.host, port: smtp.port ?? (smtp.tls === 'tls' ? 465 : 587), secure: smtp.tls === 'tls',
    requireTLS: smtp.tls === 'starttls', auth: {user: smtp.user, pass: smtp.password}});
  return async m => { await transport.sendMail({from: smtp.from, ...m}); };
}

export function requireMailer(ctx: Context): (m: Mail) => Promise<void> {
  const send = mailer(ctx);
  if (!send) throw new PappaiError('pappai.failed', 'Email is not configured. Contact the operator');
  return send;
}
