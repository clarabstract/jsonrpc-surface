// The surface with jwt-tenant-auth's real token check against a local
// issuer, and the real command runner against Postgres.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { SERVICE_NAME, createRunner, migration, runs } from '../fixtures/service.ts';
import { newWireId } from '../support/ids.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { rpc, rpcPost } from '../support/rpc.ts';
import { call, serveSurface, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';

const AUDIENCE = 'https://notes.test/';

describe('the surface with the real token check', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let server: Listening;
  const userId = newWireId();
  const home = newWireId();
  const away = newWireId();
  const scopes = [`${SERVICE_NAME}:read`, `${SERVICE_NAME}:write`];

  before(async () => {
    db = await createTestDatabase('jsonrpc_token');
    await db.migrate(migration(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    const tokenCheck = createTokenCheck({ mode: 'test', audience: AUDIENCE, trustedIssuers: [issuer.trustedIssuer] });
    server = await serveSurface({ runner: await createRunner(db.connect(ROLES.service)), authenticate: tokenCheck.authenticate, logger: memoryLogger() });
  });
  after(async () => {
    await server?.close();
    await issuer?.close();
    await db?.drop();
  });

  const token = (extra: { audience?: string; expiresIn?: number } = {}) =>
    issuer.issueToken({ audience: extra.audience ?? AUDIENCE, userId, tenants: { [home]: ['MEMBER'] }, scopes, ...(extra.expiresIn !== undefined ? { expiresIn: extra.expiresIn } : {}) });

  it('runs an operation for the caller a valid token names', async () => {
    const { status, body } = await rpcPost(server.url, await token(), rpc('shout', { text: 'hi' }, 1));
    assert.deepEqual([status, body], [200, { jsonrpc: '2.0', id: 1, result: 'HI' }]);
  });

  it('refuses a token for another audience, an expired one, and one sent only as a cookie', async () => {
    for (const bad of [await token({ audience: 'https://other.test/' }), await token({ expiresIn: -60 })]) {
      const { status, headers } = await rpcPost(server.url, bad, rpc('shout', { text: 'hi' }, 1));
      assert.equal(status, 401);
      assert.equal(headers.get('www-authenticate'), 'Bearer');
    }
    const { status } = await call(`${server.url}/jsonrpc`, undefined, { method: 'POST', body: JSON.stringify(rpc('shout', { text: 'hi' })), headers: { 'content-type': 'application/json', cookie: `token=${await token()}` } });
    assert.equal(status, 401);
  });

  describe('a token that lists several tenants and marks no default', () => {
    const several = () => issuer.issueToken({ audience: AUDIENCE, userId, tenants: { [home]: ['MEMBER'], [away]: ['MEMBER'] }, scopes });

    it('is refused as bad input when the request names no tenant, and nothing runs', async () => {
      const before = runs.get('shout') ?? 0;
      const { status, headers, body } = await rpcPost(server.url, await several(), rpc('shout', { text: 'hi' }, 1));
      assert.equal(status, 400);
      assert.equal(headers.get('connection'), 'close');
      assert.equal(headers.get('www-authenticate'), null);
      assert.deepEqual([body.id, body.error.code, Object.hasOwn(body.error, 'data')], [null, -32602, false]);
      assert.equal(runs.get('shout') ?? 0, before);
    });

    it('is refused the same way when only one tenant is left after a repeat in another case', async () => {
      const upper = home.toUpperCase();
      const token = await issuer.issueToken({ audience: AUDIENCE, userId, tenants: { [away]: ['MEMBER'], [upper.slice(0, 1) + home.slice(1)]: [], [home]: ['MEMBER'] }, scopes });
      const { status, body } = await rpcPost(server.url, token, rpc('shout', { text: 'hi' }, 1));
      assert.deepEqual([status, body.error.code], [400, -32602]);
    });

    it('runs once the request names one of them with Tenant-Id', async () => {
      const { status, body } = await rpcPost(server.url, await several(), rpc('shout', { text: 'hi' }, 1), { 'tenant-id': away });
      assert.deepEqual([status, body], [200, { jsonrpc: '2.0', id: 1, result: 'HI' }]);
    });

    it('runs in the default when the token marks one', async () => {
      const token = await issuer.issueToken({ audience: AUDIENCE, userId, tenants: { [home]: ['MEMBER'], [away]: ['MEMBER'] }, defaultTenant: home, scopes });
      assert.equal((await rpcPost(server.url, token, rpc('shout', { text: 'hi' }, 1))).status, 200);
    });
  });
});
