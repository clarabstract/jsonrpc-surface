import net from 'node:net';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthenticateResult, RequestHeaders } from 'jwt-tenant-auth';
import { newWireId } from './ids.ts';
import { createJsonRpcSurface, type JsonRpcSurface, type JsonRpcSurfaceOptions } from '../../src/index.ts';

export interface Listening {
  url: string;
  port: number;
  surface: JsonRpcSurface;
  close(): Promise<void>;
}

/**
 * A Node server that sends the surface's one path to it, as the host's router
 * does, and answers anything else 404. Like the host, it listens for
 * `checkContinue`, so Node doesn't answer `100 Continue` by itself.
 */
export async function serveSurface(options: JsonRpcSurfaceOptions): Promise<Listening> {
  const surface = createJsonRpcSurface(options);
  const route = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const path = (req.url ?? '').split('?')[0]!;
    if (path === surface.path) return void surface.handle(req, res);
    res.writeHead(404, { 'content-length': '0', connection: 'close' }).end();
  };
  const server = http.createServer({ requestTimeout: 30_000 }, route);
  server.on('checkContinue', route);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    surface,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface Answer {
  status: number;
  headers: Headers;
  body: any;
}

/** A request through fetch, with a bearer token if one is given. */
export async function call(
  url: string,
  token: string | undefined,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const response = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, headers: response.headers, body };
}

/** POSTs a JSON body. */
export function postJson(url: string, token: string | undefined, body: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  return call(url, token, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
}

/** POSTs a form-encoded body. */
export function postForm(url: string, token: string | undefined, body: string): Promise<Answer> {
  return call(url, token, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

export interface RawResult {
  /** Milliseconds from sending the headers to the first response byte, or null if none came. */
  firstByteMs: number | null;
  /** Milliseconds until the server closed the connection, or null. */
  closedMs: number | null;
  status: number | null;
  /** Everything received, as latin1 text. */
  raw: string;
}

/**
 * Sends `head` over a raw socket, then `body` after `bodyDelayMs` if the
 * connection is still open. Resolves when the server closes the connection or
 * `waitMs` passes.
 */
export function rawRequest(port: number, head: string, options: { body?: Buffer | string; bodyDelayMs?: number; waitMs?: number } = {}): Promise<RawResult> {
  const { body, bodyDelayMs = 0, waitMs = 3000 } = options;
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    const start = performance.now();
    let firstByteMs: number | null = null;
    let closedMs: number | null = null;
    let raw = '';
    const finish = () => {
      clearTimeout(timer);
      socket.destroy();
      const status = /^HTTP\/1\.1 (\d{3})/.exec(raw.replace(/^HTTP\/1\.1 100 Continue\r\n\r\n/, ''))?.[1];
      resolve({ firstByteMs, closedMs, status: status ? Number(status) : null, raw });
    };
    socket.on('connect', () => {
      socket.write(head);
      if (body !== undefined) {
        setTimeout(() => {
          if (!socket.destroyed && closedMs === null) socket.write(body, () => {});
        }, bodyDelayMs);
      }
    });
    socket.on('data', (chunk) => {
      firstByteMs ??= performance.now() - start;
      raw += chunk.toString('latin1');
    });
    socket.on('error', () => {});
    socket.on('end', () => (closedMs ??= performance.now() - start));
    socket.on('close', () => {
      closedMs ??= performance.now() - start;
      finish();
    });
    const timer = setTimeout(finish, waitMs);
  });
}

/** A request line and headers. */
export function requestHead(method: string, target: string, headers: Record<string, string>): string {
  const lines = [`${method} ${target} HTTP/1.1`, 'Host: 127.0.0.1'];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** One chunk of a chunked body, plus the final empty chunk when `last`. */
export function chunk(payload: Buffer | string, last = true): Buffer {
  const bytes = Buffer.from(payload);
  return Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from(last ? '\r\n0\r\n\r\n' : '\r\n')]);
}

export interface TestCaller {
  userId: string;
  tenantId: string;
  roles: string[];
  scopes: string[];
}

/**
 * A stand-in for jwt-tenant-auth's `authenticate`, reading only the
 * Authorization header: `member`, `admin` and `neighbour` (a member of
 * another tenant) are callers; `bad-tenant-header` and `other-tenant` get the
 * badInput and notAllowed refusals; `unnamed` lists two tenants, marks no
 * default and names none; `throws` is a fault of the token check.
 */
export function testAuthenticate(serviceName: string) {
  const scopes = [`${serviceName}:read`, `${serviceName}:write`];
  const home = newWireId();
  const callers = new Map<string, TestCaller>([
    ['member', { userId: newWireId(), tenantId: home, roles: ['MEMBER'], scopes }],
    ['admin', { userId: newWireId(), tenantId: home, roles: ['ADMIN'], scopes }],
    ['neighbour', { userId: newWireId(), tenantId: newWireId(), roles: ['MEMBER'], scopes }],
    ['reader', { userId: newWireId(), tenantId: home, roles: ['MEMBER'], scopes: [`${serviceName}:read`] }],
  ]);
  let calls = 0;
  const authenticate = async (headers: RequestHeaders): Promise<AuthenticateResult> => {
    calls++;
    const token = /^Bearer (\S+)$/.exec(headers.get('authorization') ?? '')?.[1];
    if (token === 'throws') throw new Error('issuer keys unavailable');
    if (token === 'bad-tenant-header') return { ok: false, outcome: 'badInput', message: 'Name the tenant with Tenant-Id.' };
    if (token === 'unnamed') return { ok: false, outcome: 'tenantNotNamed', message: 'Name the tenant with Tenant-Id.', tenants: [home, newWireId()] };
    if (token === 'other-tenant') return { ok: false, outcome: 'notAllowed', message: 'The token does not list that tenant.' };
    const caller = token ? callers.get(token) : undefined;
    if (caller) return { ok: true, caller, tenants: [caller.tenantId] };
    return { ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' };
  };
  return { callers, authenticate, calls: () => calls };
}
