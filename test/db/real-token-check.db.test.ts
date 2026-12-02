// The surface with jwt-tenant-auth's real token check against a local
// issuer, and the real command runner against Postgres.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { newWireId } from 'graphql-command-runner';
import { SERVICE_NAME, createRunner, migration } from '../fixtures/service.ts';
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
  const scopes = [`${SERVICE_NAME}:read`, `${SERVICE_NAME}:write`];

  before(async () => {
    db = await createTestDatabase('jsonrpc_token');
    await db.migrate(migration(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    const tokenCheck = createTokenCheck({ mode: 'test', audience: AUDIENCE, trustedIssuers: [issuer.trustedIssuer] });
    server = await serveSurface({ runner: await createRunner(db.connect(ROLES.service), memoryLogger()), authenticate: tokenCheck.authenticate, logger: memoryLogger() });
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
});
