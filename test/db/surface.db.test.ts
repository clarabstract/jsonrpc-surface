// The JSON-RPC surface over HTTP, with the real command runner against Postgres.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MASKED_MESSAGE } from '../../src/index.ts';
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from 'node-http-refusal';
import { SERVICE_NAME, createRunner, failures, migration, runs } from '../fixtures/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { call, chunk, rawRequest, requestHead, serveSurface, testAuthenticate, type Listening } from '../support/http.ts';
import { newWireId } from '../support/ids.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { notify, rpc, rpcPost } from '../support/rpc.ts';

const WIRE_ID = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

describe('the JSON-RPC surface', () => {
  let db: TestDatabase;
  let server: Listening;
  const logger = memoryLogger();
  const auth = testAuthenticate(SERVICE_NAME);
  const post = (body: unknown, token = 'member') => rpcPost(server.url, token, body);

  before(async () => {
    db = await createTestDatabase('jsonrpc');
    await db.migrate(migration(ROLES.service));
    const runner = await createRunner(db.connect(ROLES.service));
    server = await serveSurface({ runner, authenticate: auth.authenticate, logger, maxBatchSize: 5 });
  });
  after(async () => {
    await server?.close();
    await db?.drop();
  });

  /** The result of a call that must have succeeded. */
  async function result(method: string, params?: unknown, token = 'member'): Promise<any> {
    const { status, body } = await post(rpc(method, params), token);
    assert.equal(status, 200);
    assert.ok('result' in body, JSON.stringify(body));
    return body.result;
  }

  it('serves one method per operation', () => {
    assert.equal(server.surface.path, '/jsonrpc');
  });

  describe('results', () => {
    it('answers with the runner\'s result unchanged, links as bare IDs', async () => {
      const folder = (await result('addFolder', { name: 'inbox' })).folder.id;
      const other = (await result('addFolder', { name: 'other' })).folder.id;
      const added = await result('addNote', { body: 'linked', colour: 'BLUE', folderId: folder, alsoInIds: [other, folder] });
      assert.match(added.note.id, WIRE_ID);
      assert.deepEqual(added, { note: { id: added.note.id, body: 'linked', colour: 'BLUE', folder, alsoIn: [other, folder] }, errors: [] });
      const read = await result('note', { id: added.note.id });
      assert.deepEqual(read, added.note);
      assert.ok((await result('notes')).some((n: { id: string }) => n.id === added.note.id));
    });

    it('takes params as they are, explicit nulls included, and none as no arguments', async () => {
      const full = await result('echo', { text: null, count: 2, filter: { min: null, colours: ['RED'] } });
      assert.deepEqual(full.given, ['count', 'filter', 'text']);
      assert.equal(full.text, null);
      assert.deepEqual(full.filter, { min: null, name: null, colours: ['RED'] });
      assert.deepEqual((await result('echo')).given, []);
      assert.deepEqual((await result('echo', {})).given, []);
    });

    it('sends each value in its one text form', async () => {
      const id = newWireId();
      const echoed = await result('echo', { id: id.toUpperCase(), at: '2026-12-02T10:00:00.5+02:00', amount: '+007.50', day: '2026-02-28' });
      assert.deepEqual([echoed.id, echoed.at, echoed.amount, echoed.day], [id, '2026-12-02T08:00:00.5Z', '7.50', '2026-02-28']);
    });
  });

  describe('errors', () => {
    async function error(method: string, params: unknown, token = 'member'): Promise<any> {
      const { status, body } = await post(rpc(method, params, 1), token);
      assert.equal(status, 200);
      assert.equal(body.id, 1);
      assert.ok(body.error, JSON.stringify(body));
      return body.error;
    }

    it('answers malformed values as invalid params, and an unmet required argument too', async () => {
      const before = runs.get('echo');
      for (const params of [{ id: 'abc' }, { at: '2026-12-02T10:00:00' }, { amount: '1e3' }, { day: '2026-02-30' }, { count: '3' }, { count: 99999999999 }, { colour: 'red' }, { filter: { min: 'x' } }]) {
        assert.equal((await error('echo', params)).code, -32602, JSON.stringify(params));
      }
      assert.equal((await error('shout', {})).code, -32602);
      assert.equal(runs.get('echo'), before);
    });

    it('answers a handler\'s bad input as invalid params, with its message', async () => {
      assert.deepEqual(await error('refuse', { text: 'x' }), { code: -32602, message: 'That text is refused.' });
    });

    it('answers a well-formed ID that matches nothing as not found (-32004), carrying the type name', async () => {
      const e = await error('note', { id: newWireId() });
      assert.equal(e.code, -32004);
      assert.deepEqual(Object.keys(e.data), ['errors']);
      assert.equal(e.data.errors.length, 1);
      assert.equal(e.data.errors[0].__typename, 'NotFound');
      assert.equal(e.message, e.data.errors[0].message);
    });

    it('answers a null result that is not an entity as a result of null, not as not found', async () => {
      assert.equal(await result('noTags', {}), null);
    });

    it('answers a declared error (-32009) with its type name and fields, and NotFound in a payload as -32004', async () => {
      const folder = (await result('addFolder', { name: 'taken' })).folder.id;
      const first = await result('addNote', { body: 'only once', colour: 'RED', folderId: folder });
      const again = await error('addNote', { body: 'only once', colour: 'BLUE', folderId: folder });
      assert.equal(again.code, -32009);
      assert.equal(again.message, 'A note with that body exists.');
      assert.deepEqual(again.data, { note: null, errors: [{ __typename: 'BodyTaken', message: 'A note with that body exists.', note: first.note }] });
      const missing = await error('addNote', { body: 'nowhere', colour: 'RED', folderId: newWireId() });
      assert.deepEqual([missing.code, missing.data.errors[0].__typename], [-32004, 'NotFound']);
    });

    it('answers a role or scope not allowed as -32003', async () => {
      assert.equal((await error('adminReport', {})).code, -32003);
      assert.equal(await result('adminReport', {}, 'admin'), 'all good');
      assert.equal((await error('addFolder', { name: 'x' }, 'reader')).code, -32003);
    });

    it('answers an unexpected failure as -32603 with nothing about it', async () => {
      assert.deepEqual(await error('explode', {}), { code: -32603, message: MASKED_MESSAGE });
      assert.ok(failures.some((f) => f.operation === 'explode'), 'logged for the operator, by the runner');
    });

    it('keeps each tenant to its own rows', async () => {
      const folder = (await result('addFolder', { name: 'mine' })).folder.id;
      const note = (await result('addNote', { body: 'private', colour: 'RED', folderId: folder })).note;
      assert.equal((await error('note', { id: note.id }, 'neighbour')).code, -32004);
      assert.ok(!(await result('notes', {}, 'neighbour')).some((n: { body: string }) => n.body === 'private'));
    });
  });

  describe('idempotency keys', () => {
    it('takes the key as an ordinary param and returns the first result to a retry, without running the mutation again', async () => {
      const key = `key-${newWireId()}`;
      const first = await result('addFolder', { name: 'once', idempotencyKey: key });
      const count = runs.get('addFolder');
      assert.deepEqual(await result('addFolder', { name: 'once', idempotencyKey: key }), first);
      assert.equal(runs.get('addFolder'), count);
      const other = await post(rpc('addFolder', { name: 'different', idempotencyKey: key }));
      assert.equal(other.body.error.code, -32602);
      assert.equal(runs.get('addFolder'), count);
    });

    it('returns the first result to a retry inside a batch too', async () => {
      const key = `key-${newWireId()}`;
      const { body } = await post([rpc('addFolder', { name: 'twice', idempotencyKey: key }, 1), rpc('addFolder', { name: 'twice', idempotencyKey: key }, 2)]);
      assert.deepEqual(body[0].result, body[1].result);
    });

    it('takes no key on a mutation declared idempotent', async () => {
      const id = (await result('addFolder', { name: 'to rename' })).folder.id;
      assert.equal((await post(rpc('renameFolder', { id, name: 'renamed', idempotencyKey: 'k' }))).body.error.code, -32602);
    });
  });

  describe('batches', () => {
    it('mixes successes, declared errors, failures and notifications, replying in order with one array', async () => {
      const folder = (await result('addFolder', { name: 'batch' })).folder.id;
      const kept = await post([
        rpc('addNote', { body: 'b1', colour: 'RED', folderId: folder }, 'a'),
        notify('addNote', { body: 'b-note', colour: 'RED', folderId: folder }),
        rpc('addNote', { body: 'b1', colour: 'RED', folderId: folder }, 'b'),
        rpc('explode', {}, 'd'),
        rpc('notes', {}, 'e'),
      ]);
      assert.equal(kept.status, 200);
      assert.deepEqual(kept.body.map((r: { id: string }) => r.id), ['a', 'b', 'd', 'e']);
      assert.equal(kept.body[0].result.note.body, 'b1');
      assert.equal(kept.body[1].error.code, -32009);
      assert.equal(kept.body[1].error.data.errors[0].__typename, 'BodyTaken');
      assert.deepEqual(kept.body[2].error, { code: -32603, message: MASKED_MESSAGE });
      // Calls that failed leave the others' effects in place, notification included.
      const bodies = kept.body[3].result.map((n: { body: string }) => n.body);
      assert.ok(bodies.includes('b1') && bodies.includes('b-note'));
    });

    it('runs the calls in the order sent, each seeing the one before', async () => {
      const { body } = await post([rpc('addFolder', { name: 'first' }, 1), rpc('addFolder', { name: 'second' }, 2), rpc('notes', {}, 3)]);
      assert.deepEqual(body.map((r: { id: number }) => r.id), [1, 2, 3]);
      assert.match(body[1].result.folder.id, WIRE_ID);
      assert.ok(body[0].result.folder.id < body[1].result.folder.id, 'IDs sort in creation order');
    });

    it('refuses a batch over the cap whole, before any call runs', async () => {
      const before = runs.get('addFolder') ?? 0;
      const { status, body } = await post(Array.from({ length: 6 }, (_, i) => rpc('addFolder', { name: `over ${i}` }, i)));
      assert.equal(status, 200);
      assert.deepEqual([Array.isArray(body), body.id, body.error.code], [false, null, -32600]);
      assert.equal(runs.get('addFolder') ?? 0, before);
      assert.equal((await post(Array.from({ length: 5 }, (_, i) => rpc('addFolder', { name: `at cap ${i}` }, i)))).body.length, 5);
    });
  });

  describe('the token check', () => {
    it('refuses a request without a valid token with 401 in the JSON-RPC form, whatever it sends', async () => {
      for (const token of [undefined, 'forged']) {
        const { status, headers, body } = await rpcPost(server.url, token, rpc('shout', { text: 'hi' }, 1));
        assert.equal(status, 401);
        assert.equal(headers.get('www-authenticate'), 'Bearer');
        assert.equal(headers.get('connection'), 'close');
        assert.deepEqual(body, { jsonrpc: '2.0', id: null, error: { code: 401, message: 'A valid bearer token is required.' } });
      }
      const odd = await call(`${server.url}/jsonrpc?x=1`, undefined, { method: 'PUT', body: 'not json', headers: { 'content-type': 'text/plain' } });
      assert.equal(odd.status, 401);
    });

    it('takes the token only as a bearer token in Authorization, never from a cookie or the query string', async () => {
      const cookie = await call(`${server.url}/jsonrpc`, undefined, { method: 'POST', body: JSON.stringify(rpc('shout', { text: 'x' })), headers: { cookie: 'token=member; authorization=Bearer member', 'content-type': 'application/json' } });
      assert.equal(cookie.status, 401);
      assert.equal((await call(`${server.url}/jsonrpc?access_token=member`, undefined, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 401);
    });

    it('answers the token check\'s other refusals with their codes, and its failure as a masked 500', async () => {
      const bad = await post(rpc('shout', { text: 'x' }), 'bad-tenant-header');
      assert.deepEqual([bad.status, bad.body.error.code], [400, -32602]);
      const notAllowed = await post(rpc('shout', { text: 'x' }), 'other-tenant');
      assert.deepEqual([notAllowed.status, notAllowed.body.error.code], [403, -32003]);
      const before = runs.get('shout') ?? 0;
      const unnamed = await post(rpc('shout', { text: 'x' }), 'unnamed');
      assert.deepEqual([unnamed.status, unnamed.body.id, unnamed.body.error], [400, null, { code: -32602, message: 'Name the tenant with Tenant-Id.' }]);
      assert.equal(runs.get('shout') ?? 0, before, 'no tenant is picked for the caller');
      const failed = await post(rpc('shout', { text: 'x' }), 'throws');
      assert.deepEqual([failed.status, failed.body.error], [500, { code: -32603, message: MASKED_MESSAGE }]);
    });

    it('refuses before any of the body arrives, sends no 100 Continue, and closes the connection', async () => {
      const head = requestHead('POST', '/jsonrpc', { 'content-type': 'application/json', 'content-length': '13', expect: '100-continue' });
      const result = await rawRequest(server.port, head, { body: '{"name":"no"}', bodyDelayMs: 1500, waitMs: 3000 });
      assert.equal(result.status, 401);
      assert.doesNotMatch(result.raw, /100 Continue/);
      assert.ok(result.firstByteMs! < 1000, `answered before the body was sent (${result.firstByteMs} ms)`);
      assert.ok(result.closedMs! < 1500, 'and closed the connection');
    });

    it('does not run a call whose body arrived with a bad token', async () => {
      const before = runs.get('addFolder') ?? 0;
      await rpcPost(server.url, 'forged', rpc('addFolder', { name: 'sneaky' }));
      assert.equal(runs.get('addFolder') ?? 0, before);
    });

    it('sends 100 Continue to a caller with a valid token, then runs the call', async () => {
      const body = JSON.stringify(rpc('shout', { text: 'go' }, 1));
      const head = requestHead('POST', '/jsonrpc', { authorization: 'Bearer member', 'content-type': 'application/json', 'content-length': String(body.length), expect: '100-continue', connection: 'close' });
      const raw = await rawRequest(server.port, head, { body, bodyDelayMs: 300 });
      assert.match(raw.raw, /^HTTP\/1\.1 100 Continue/);
      assert.equal(raw.status, 200);
      assert.match(raw.raw, /"result":"GO"/);
    });
  });

  describe('the request body limit', () => {
    it('refuses a stated length over the limit with 413 before reading any of it', async () => {
      const head = requestHead('POST', '/jsonrpc', { authorization: 'Bearer member', 'content-type': 'application/json', 'content-length': String(DEFAULT_MAX_REQUEST_BODY_SIZE + 1) });
      const result = await rawRequest(server.port, head, { body: 'x', bodyDelayMs: 1500 });
      assert.equal(result.status, 413);
      assert.match(result.raw, /"code":-32602/);
      assert.ok(result.firstByteMs! < 1000);
    });

    it('refuses a chunked body once it crosses the limit, and closes the connection', async () => {
      const head = requestHead('POST', '/jsonrpc', { authorization: 'Bearer member', 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      const result = await rawRequest(server.port, head, { body: chunk(Buffer.alloc(DEFAULT_MAX_REQUEST_BODY_SIZE + 10, 0x20), false), waitMs: 5000 });
      assert.ok(result.status === 413 || result.status === null, `413 or a reset, got ${result.status}`);
      assert.ok(result.closedMs !== null && result.closedMs < 5000, 'the connection was closed');
    });

    it('accepts a body of exactly the limit', async () => {
      const call1 = JSON.stringify(rpc('shout', { text: 'big' }, 1));
      const { status, body } = await post(call1 + ' '.repeat(DEFAULT_MAX_REQUEST_BODY_SIZE - call1.length));
      assert.equal(status, 200);
      assert.equal(body.result, 'BIG');
    });

    it('takes a smaller limit from its options', async () => {
      const small = await serveSurface({ runner: await createRunner(db.connect(ROLES.service)), authenticate: auth.authenticate, logger, maxRequestBodySize: 64 });
      try {
        assert.equal((await rpcPost(small.url, 'member', rpc('shout', { text: 'ok' }, 1))).status, 200);
        const big = await rpcPost(small.url, 'member', rpc('shout', { text: 'x'.repeat(100) }, 1));
        assert.deepEqual([big.status, big.body.error.code], [413, -32602]);
      } finally {
        await small.close();
      }
    });
  });
});
