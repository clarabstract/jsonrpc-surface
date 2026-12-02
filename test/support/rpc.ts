import { postJson, type Answer } from './http.ts';

let nextId = 1;
const NO_ID = Symbol('no id');

/** One JSON-RPC call (named params), as a request object. */
export function rpc(method: string, params?: unknown, id: string | number | null | typeof NO_ID = nextId++): Record<string, unknown> {
  return { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}), ...(id !== NO_ID ? { id } : {}) };
}

/** A notification: a call with no id. */
export function notify(method: string, params?: unknown): Record<string, unknown> {
  return rpc(method, params, NO_ID);
}

/** POSTs a request (one call, a batch, or raw text) to the surface's path. */
export function rpcPost(url: string, token: string | undefined, body: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  return postJson(`${url}/jsonrpc`, token, body, headers);
}
