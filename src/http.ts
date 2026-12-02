// Small HTTP helpers, copied from rest-surface (a later pass consolidates the
// shared ones across surfaces): reading headers, reading a bounded body,
// the media type and Accept checks.
import type { IncomingMessage } from 'node:http';
import type { RequestHeaders } from 'jwt-tenant-auth';

// Node's own test for a request that waits for `100 Continue`.
export const EXPECTS_CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i;
export const TOO_LARGE = Symbol('too large');

/** A Node request's headers as the token check reads them: by name, any case. */
export function headersOf(req: IncomingMessage): RequestHeaders {
  return {
    get(name: string) {
      const value = req.headers[name.toLowerCase()];
      if (value === undefined) return null;
      return Array.isArray(value) ? value.join(', ') : value;
    },
  };
}

/** The path of an origin-form request target, compared exactly; null for any other form. */
export function requestPath(target: string | undefined): string | null {
  if (typeof target !== 'string' || target[0] !== '/') return null;
  const query = target.indexOf('?');
  return query === -1 ? target : target.slice(0, query);
}

/** The media type, lowercased; null when absent or when its charset isn't UTF-8. */
export function mediaType(header: string | undefined): string | null {
  if (!header) return null;
  const [type = '', ...params] = header.split(';').map((part) => part.trim().toLowerCase());
  for (const param of params) {
    const [name, value] = param.split('=').map((part) => part.trim());
    if (name === 'charset' && value?.replace(/^"|"$/g, '') !== 'utf-8') return null;
  }
  return type;
}

/**
 * Whether an Accept header lets the answer be application/json: the most
 * specific range that covers it must have a q above 0. No header accepts anything.
 */
export function acceptsJson(header: string | undefined): boolean {
  if (header === undefined || header.trim() === '') return true;
  let best: { specificity: number; q: number } | undefined;
  for (const range of header.split(',')) {
    const [type = '', ...params] = range.split(';').map((part) => part.trim().toLowerCase());
    const specificity = type === 'application/json' ? 3 : type === 'application/*' ? 2 : type === '*/*' ? 1 : 0;
    if (specificity === 0) continue;
    let q = 1;
    for (const param of params) {
      const [name, value] = param.split('=').map((part) => part.trim());
      if (name === 'q') q = Number(value);
    }
    if (Number.isNaN(q)) q = 0;
    if (!best || specificity > best.specificity) best = { specificity, q };
  }
  return best !== undefined && best.q > 0;
}

/**
 * The body, or TOO_LARGE as soon as it passes `limit` (reading then stops,
 * and the refusal closes the connection). Rejects if the client goes away.
 */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer | typeof TOO_LARGE> {
  return new Promise((resolve, reject) => {
    if (req.destroyed) {
      reject(new Error('the request closed before its body was read'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
      req.off('error', onClose);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) {
        done();
        req.pause();
        resolve(TOO_LARGE);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      done();
      resolve(Buffer.concat(chunks));
    };
    const onClose = () => {
      done();
      reject(new Error('the request closed before its body ended'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', onClose);
    req.on('error', onClose);
  });
}

export function errorDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: String(error) };
  const out: Record<string, unknown> = { name: error.name, message: error.message, stack: error.stack };
  if (error.cause !== undefined) out['cause'] = errorDetails(error.cause);
  return out;
}
