// The JSON-RPC 2.0 protocol rules, over HTTP, with a stand-in runner (no database).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildSchema } from 'graphql';
import type { CommandRunner } from 'graphql-command-runner';
import { call, chunk, rawRequest, requestHead, serveSurface, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { notify, rpc, rpcPost } from '../support/rpc.ts';

const schema = buildSchema(`
  type Query { add(a: Int!, b: Int): Int!  slow(label: String!): String! }
  type Mutation { bump: Int! }
`);

const executed: string[] = [];
let inFlight = 0;
let maxInFlight = 0;

const runner = {
  service: { schema, operations: [
    { name: 'add', kind: 'query', responseDocument: 'query add($a: Int!, $b: Int) { add(a: $a, b: $b) }' },
    { name: 'slow', kind: 'query', responseDocument: 'query slow($label: String!) { slow(label: $label) }' },
    { name: 'bump', kind: 'mutation', responseDocument: 'mutation bump { bump }' },
  ] },
  async execute(request: { operationName?: string | null; variables?: Record<string, unknown> | null }) {
    const name = request.operationName!;
    executed.push(name === 'slow' ? `slow:${request.variables?.['label']}` : name);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, name === 'slow' ? 15 : 0));
    inFlight--;
    const ok = (result: unknown) => ({ outcome: 'ok', result, response: { data: { [name]: result } } });
    if (name === 'add') {
      if (typeof request.variables?.['a'] !== 'number') return { outcome: 'badInput', message: 'a must be a number.', response: {} };
      return ok(Number(request.variables['a']) + Number(request.variables?.['b'] ?? 0));
    }
    if (name === 'slow') return ok(String(request.variables?.['label']));
    return ok(1);
  },
} as unknown as CommandRunner;

const authenticate = async (headers: { get(name: string): string | null }) => {
  const auth = headers.get('authorization');
  if (auth === 'Bearer ok') return { ok: true, caller: { userId: 'u', tenantId: 't', roles: [], scopes: [] }, tenants: ['t'] } as never;
  if (auth === 'Bearer wordy') return { ok: false, outcome: 'unauthenticated', message: 'x'.repeat(5000) } as never;
  if (auth === 'Bearer wordy-403') return { ok: false, outcome: 'notAllowed', message: 'x'.repeat(5000) } as never;
  if (auth === 'Bearer wordy-400') return { ok: false, outcome: 'tenantNotNamed', message: 'x'.repeat(5000), tenants: ['t'] } as never;
  if (auth === 'Bearer one-left') return { ok: false, outcome: 'tenantNotNamed', message: 'Name the tenant with Tenant-Id.', tenants: ['t'] } as never;
  return { ok: false, outcome: 'unauthenticated', message: 'A valid bearer token is required.' } as never;
};

describe('JSON-RPC 2.0 over HTTP', () => {
  let server: Listening;
  const logger = memoryLogger();
  before(async () => {
    server = await serveSurface({ runner, authenticate, logger, maxBatchSize: 4 });
  });
  after(() => server.close());
  const post = (body: unknown, headers?: Record<string, string>) => rpcPost(server.url, 'ok', body, headers);

  it('answers a call with its id and the operation\'s result', async () => {
    const { status, body } = await post(rpc('add', { a: 1, b: 2 }, 7));
    assert.equal(status, 200);
    assert.deepEqual(body, { jsonrpc: '2.0', id: 7, result: 3 });
    assert.deepEqual((await post(rpc('add', { a: 4 }, 'x'))).body, { jsonrpc: '2.0', id: 'x', result: 4 });
    assert.deepEqual((await post(rpc('bump', undefined, null))).body, { jsonrpc: '2.0', id: null, result: 1 });
  });

  it('runs a notification and sends no reply', async () => {
    executed.length = 0;
    const answer = await post(notify('bump'));
    assert.equal(answer.status, 204);
    assert.equal(answer.body, '');
    assert.deepEqual(executed, ['bump']);
    // Even a failing notification gets nothing.
    assert.equal((await post(notify('nope'))).status, 204);
    assert.equal((await post(notify('add', { a: 'x' }))).status, 204);
  });

  it('answers a parse error (-32700) with a null id', async () => {
    for (const text of ['{', '', 'nope']) {
      const { status, body } = await post(text);
      assert.equal(status, 200);
      assert.deepEqual([body.jsonrpc, body.id, body.error.code], ['2.0', null, -32700], text);
    }
    const notUtf8 = await call(`${server.url}/jsonrpc`, 'ok', { method: 'POST', body: new Blob([Buffer.from([0x7b, 0xff, 0x7d])]) as unknown as string, headers: { 'content-type': 'application/json' } });
    assert.equal(notUtf8.body.error.code, -32700);
  });

  it('answers an invalid request (-32600) with the id when it can be read, else null', async () => {
    const bad: [unknown, unknown][] = [
      [{ jsonrpc: '2.0', method: 'add', id: 1, params: 5 }, 1],
      [{ jsonrpc: '2.0', method: 'add', id: 1, params: null }, 1],
      [{ method: 'add', id: 2 }, 2],
      [{ jsonrpc: '1.0', method: 'add', id: 3 }, 3],
      [{ jsonrpc: '2.0', id: 4 }, 4],
      [{ jsonrpc: '2.0', method: 5, id: 5 }, 5],
      [{ jsonrpc: '2.0', method: 'add', id: { a: 1 } }, null],
      [{ jsonrpc: '2.0', method: 'add', id: true }, null],
      [{ jsonrpc: '2.0', method: 'add', params: 1 }, null],
      [5, null],
      [null, null],
      ['add', null],
    ];
    for (const [request, id] of bad) {
      const { status, body } = await post(JSON.stringify(request));
      assert.equal(status, 200, JSON.stringify(request));
      assert.deepEqual([body.id, body.error?.code], [id, -32600], JSON.stringify(request));
    }
  });

  it('answers an unknown method (-32601), including names that exist on objects', async () => {
    for (const method of ['nope', 'rpc.discover', 'constructor', '__proto__', 'toString', 'Add', '']) {
      const { body } = await post(rpc(method, {}, 9));
      assert.deepEqual([body.id, body.error.code], [9, -32601], method);
    }
  });

  it('answers params given by position, and params naming no argument, as invalid params (-32602)', async () => {
    for (const params of [[1, 2], [], { a: 1, c: 3 }, { a: 1, constructor: 1 }]) {
      const { body } = await post(rpc('add', params, 1));
      assert.equal(body.error?.code, -32602, JSON.stringify(params));
    }
    assert.equal((await post('{"jsonrpc":"2.0","id":1,"method":"add","params":{"a":1,"__proto__":{"x":1}}}')).body.error.code, -32602);
  });

  describe('batches', () => {
    it('answers a batch with one array, in the order sent, leaving out notifications', async () => {
      executed.length = 0;
      const { status, body } = await post([rpc('slow', { label: 'a' }, 1), notify('bump'), rpc('nope', {}, 2), rpc('slow', { label: 'b' }, 3)]);
      assert.equal(status, 200);
      assert.deepEqual(body, [
        { jsonrpc: '2.0', id: 1, result: 'a' },
        { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'No operation has that name.' } },
        { jsonrpc: '2.0', id: 3, result: 'b' },
      ]);
      assert.deepEqual(executed, ['slow:a', 'bump', 'slow:b']);
    });

    it('runs the calls one after another, never together', async () => {
      maxInFlight = 0;
      await post([1, 2, 3, 4].map((n) => rpc('slow', { label: String(n) }, n)));
      assert.equal(maxInFlight, 1);
    });

    it('answers an invalid call inside a batch in its place, and keeps going', async () => {
      const { body } = await post([rpc('add', { a: 1 }, 1), 5, { jsonrpc: '2.0', method: 'add', id: 'z', params: 'x' }, rpc('add', { a: 2 }, 4)]);
      assert.deepEqual(
        body.map((r: { id: unknown; error?: { code: number }; result?: unknown }) => [r.id, r.error?.code ?? r.result]),
        [[1, 1], [null, -32600], ['z', -32600], [4, 2]],
      );
    });

    it('sends nothing for a batch of only notifications', async () => {
      executed.length = 0;
      const { status, body } = await post([notify('bump'), notify('bump')]);
      assert.equal(status, 204);
      assert.equal(body, '');
      assert.deepEqual(executed, ['bump', 'bump']);
    });

    it('refuses an empty batch as one invalid request', async () => {
      const { body } = await post([]);
      assert.deepEqual([Array.isArray(body), body.id, body.error.code], [false, null, -32600]);
    });

    it('accepts a batch of exactly the cap, and refuses one over it whole before any call runs', async () => {
      const calls = (n: number) => Array.from({ length: n }, (_, i) => rpc('bump', undefined, i));
      assert.equal((await post(calls(4))).body.length, 4);
      executed.length = 0;
      const { status, body } = await post(calls(5));
      assert.equal(status, 200);
      assert.deepEqual([Array.isArray(body), body.id, body.error.code], [false, null, -32600]);
      assert.deepEqual(executed, []);
      // Notifications count towards the cap too.
      assert.equal((await post(Array.from({ length: 5 }, () => notify('bump')))).body.error.code, -32600);
      assert.deepEqual(executed, []);
    });
  });

  describe('HTTP', () => {
    it('refuses a request without a valid token before anything else, whatever it sends', async () => {
      for (const token of [undefined, 'bad']) {
        const { status, headers, body } = await rpcPost(server.url, token, rpc('add', { a: 1 }));
        assert.equal(status, 401);
        assert.equal(headers.get('www-authenticate'), 'Bearer');
        assert.deepEqual([body.id, body.error.code], [null, 401]);
      }
      const odd = await call(`${server.url}/jsonrpc`, undefined, { method: 'PUT', body: 'x', headers: { 'content-type': 'text/plain' } });
      assert.equal(odd.status, 401);
    });

    it('refuses other methods, media types, Accept headers and paths', async () => {
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const answer = await call(`${server.url}/jsonrpc`, 'ok', { method });
        assert.equal(answer.status, 405, method);
        assert.equal(answer.body.error.code, -32602);
        assert.equal(answer.headers.get('allow'), 'POST');
      }
      for (const type of ['text/plain', 'application/json; charset=latin1', 'application/x-www-form-urlencoded']) {
        const answer = await call(`${server.url}/jsonrpc`, 'ok', { method: 'POST', body: '{}', headers: { 'content-type': type } });
        assert.equal(answer.status, 415, type);
        assert.equal(answer.body.error.code, -32602);
      }
      const notAcceptable = await post(rpc('bump'), { accept: 'text/html' });
      assert.deepEqual([notAcceptable.status, notAcceptable.body.error.code], [406, -32602]);
    });

    it('keeps a refusal without a valid token to 1 KiB, whatever the token check says', async () => {
      for (const token of [undefined, 'bad', 'wordy']) {
        const answer = await call(`${server.url}/jsonrpc`, token, { method: 'POST', body: JSON.stringify(rpc('bump')), headers: { 'content-type': 'application/json' } });
        assert.equal(answer.status, 401);
        assert.ok(Buffer.byteLength(JSON.stringify(answer.body)) <= 1024, String(token));
      }
      for (const [token, status] of [['wordy-403', 403], ['wordy-400', 400]] as const) {
        const answer = await rpcPost(server.url, token, rpc('bump'));
        assert.equal(answer.status, status);
        assert.ok(Buffer.byteLength(JSON.stringify(answer.body)) <= 1024, token);
      }
      const wordy = await rpcPost(server.url, 'wordy', rpc('bump'));
      assert.deepEqual(wordy.body, { jsonrpc: '2.0', id: null, error: { code: 401, message: 'A valid bearer token is required.' } });
    });

    it('refuses a compressed body after the token check, without reading it', async () => {
      executed.length = 0;
      for (const encoding of ['gzip', 'deflate', 'br', 'identity, gzip', 'x-anything']) {
        const answer = await post(rpc('bump', undefined, 1), { 'content-encoding': encoding });
        assert.deepEqual([answer.status, answer.body.error?.code], [415, -32602], encoding);
      }
      assert.deepEqual(executed, []);
      assert.equal((await rpcPost(server.url, undefined, rpc('bump'), { 'content-encoding': 'gzip' })).status, 401);
      assert.equal((await post(rpc('bump', undefined, 1), { 'content-encoding': 'identity' })).status, 200);
      executed.length = 0;
      const head = requestHead('POST', '/jsonrpc', { authorization: 'Bearer ok', 'content-type': 'application/json', 'transfer-encoding': 'gzip, chunked', connection: 'close' });
      const gzipped = await rawRequest(server.port, head, { body: chunk('{}'), waitMs: 2000 });
      assert.equal(gzipped.status, 415);
      assert.deepEqual(executed, []);
    });

    it('refuses a request that names no tenant as bad input, even when only one is offered, and runs nothing', async () => {
      executed.length = 0;
      const { status, headers, body } = await rpcPost(server.url, 'one-left', rpc('bump', undefined, 1));
      assert.equal(status, 400);
      assert.equal(headers.get('connection'), 'close');
      assert.deepEqual(body, { jsonrpc: '2.0', id: null, error: { code: -32602, message: 'Name the tenant with Tenant-Id.' } });
      assert.deepEqual(executed, []);
    });

    it('answers 500 with nothing about it when the token check throws', async () => {
      const failing = await serveSurface({
        runner,
        authenticate: async () => {
          throw new Error('keys unavailable');
        },
        logger,
      });
      try {
        const { status, body } = await rpcPost(failing.url, 'ok', rpc('bump'));
        assert.deepEqual([status, body.error.code, body.error.message], [500, -32603, 'Unexpected error.']);
      } finally {
        await failing.close();
      }
    });

    it('refuses bad options, naming each', async () => {
      await assert.rejects(
        serveSurface({ runner: {} as never, authenticate: 1 as never, maxBatchSize: 0, maxRequestBodySize: 0 }),
        /runner[\s\S]*authenticate[\s\S]*maxRequestBodySize[\s\S]*maxBatchSize/,
      );
    });
  });
});
