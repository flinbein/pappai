// The pappai message protocol: JSON lines of {id, method, params} requests and {id, result} | {id, error} responses.

export const ERROR_CODES: readonly string[] = [
  'invalid_request', 'not_found', 'invalid_input', 'permission_denied', 'app_stopped', 'lease_suspended',
  'lease_revoked', 'queue_full', 'timeout', 'cancelled', 'failed', 'terminal_required', 'invalid_result',
  'conflict', 'version_mismatch', 'file_exists', 'not_empty', 'wrong_type', 'io',
].map(code => `pappai.${code}`);

export type ErrorObject = {code: string; message?: string; data?: unknown};

export class PappaiError extends Error {
  code: string;
  data?: unknown;
  constructor(code: string, message?: string, data?: unknown) {
    super(message ?? code);
    this.code = code;
    if (message === undefined) this.message = '';
    if (data !== undefined) this.data = data;
  }
  toJSON(): ErrorObject {
    return {code: this.code, ...(this.message ? {message: this.message} : {}), ...(this.data !== undefined ? {data: this.data} : {})};
  }
}

// Runs a validator of one input field and reports error paths from the method input (/permissions/0/node).
export function atField<T>(field: string, fn: () => T): T {
  try { return fn(); } catch (e) {
    if (e instanceof PappaiError && e.code === 'pappai.invalid_input' && typeof (e.data as any)?.path === 'string')
      e.data = {...(e.data as object), path: '/' + field + (e.data as any).path};
    throw e;
  }
}

export type Id = string | number;
export type Request = {id: Id; method: string; params?: unknown};
export type Notification = {method: string; params?: unknown};
export type Response = {id: Id | null; result: unknown} | {id: Id | null; error: ErrorObject};
export type Message = Request | Notification | Response;

const invalid = (message: string) => new PappaiError('pappai.invalid_request', message);
const isId = (v: unknown) => typeof v === 'string' || typeof v === 'number';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseMessage(line: string): Message {
  let value: unknown;
  try { value = JSON.parse(line); } catch { throw invalid('Message is not valid JSON'); }
  if (!isObject(value)) throw invalid('Message must be a JSON object');
  if ('method' in value) {
    if (typeof value.method !== 'string' || !value.method) throw invalid('Method must be a non-empty string');
    if ('id' in value && !isId(value.id)) throw invalid('Request ID must be a string or a number');
    return value as Request | Notification;
  }
  if ('id' in value && (value.id === null || isId(value.id))) {
    if ('result' in value) return value as Response;
    if (isObject(value.error) && typeof value.error.code === 'string') return value as Response;
  }
  throw invalid('Message is neither a request nor a response');
}

export function encode(message: Message): string {
  return JSON.stringify(message) + '\n';
}

export class LineReader {
  #chunks: Buffer[] = [];
  #size = 0;
  #onLine: (line: string) => void;
  #maxLine: number;
  #onLong?: (head: string) => boolean;
  #skipping = false;
  // onLong gets the start of a line that is too long and tells whether to skip the rest of it and go on.
  constructor(onLine: (line: string) => void, maxLine = 16 * 1024 * 1024, onLong?: (head: string) => boolean) {
    this.#onLong = onLong;
    this.#onLine = onLine;
    this.#maxLine = maxLine;
  }
  push(chunk: Buffer): void {
    let start = 0;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
      this.#append(chunk.subarray(start, i));
      start = i + 1;
      if (this.#skipping) { this.#skipping = false; continue; }
      const line = Buffer.concat(this.#chunks).toString('utf8');
      this.#chunks = [];
      this.#size = 0;
      this.#onLine(line);
    }
    this.#append(chunk.subarray(start));
  }
  #append(part: Buffer) {
    if (!part.length || this.#skipping) return;
    this.#size += part.length;
    if (this.#size > this.#maxLine) {
      const head = this.#onLong && Buffer.concat([...this.#chunks, part]).subarray(0, 1024).toString('utf8');
      this.#chunks = [];
      this.#size = 0;
      if (head !== undefined && this.#onLong!(head)) { this.#skipping = true; return; }
      throw invalid('Line too long');
    }
    this.#chunks.push(part);
  }
}

export const leaseNotAccepted = () => new PappaiError('pappai.invalid_input', 'The method does not accept a lease', {path: '/lease'});
