// One embedded-postgres cluster per test run, a database per test file.
// The cluster is started by global-setup.ts; test files only read its port.
// Data dirs and TEMP stay inside the package (.data, .tmp).
import path from 'node:path';
import fs from 'node:fs/promises';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA_ROOT = path.join(PACKAGE_ROOT, '.data');
const TEMP_DIR = path.join(PACKAGE_ROOT, '.tmp');
const INFO_FILE = path.join(DATA_ROOT, 'cluster.json');
const ENV_KEY = 'PG_TEST_CLUSTER';

/** Logins every test database can use. Each one's password is its name. */
export const ROLES = {
  superuser: 'postgres',
  owner: 'table_owner',
  service: 'service_login',
} as const;

const ROLES_SQL = `
CREATE ROLE ${ROLES.owner} LOGIN PASSWORD '${ROLES.owner}' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE ${ROLES.service} LOGIN PASSWORD '${ROLES.service}' NOSUPERUSER NOBYPASSRLS;
`;

interface ClusterInfo {
  port: number;
  dataDir: string;
}

type Child = { pid?: number; once(event: 'exit', fn: () => void): void };
let running: { pg: { stop(): Promise<void>; process?: Child }; info: ClusterInfo; pgCtl: string } | undefined;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

function run(cmd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function pgCtlPath(): Promise<string> {
  const bin = (await import('@embedded-postgres/windows-x64')) as { pg_ctl: string };
  return bin.pg_ctl;
}

/** Stops clusters a crashed earlier run left behind, then removes their data dirs. */
async function cleanEarlierRuns(pgCtl: string): Promise<void> {
  const entries = await fs.readdir(DATA_ROOT, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
    const dir = path.join(DATA_ROOT, entry.name);
    const pidFile = await fs.stat(path.join(dir, 'postmaster.pid')).then(() => true, () => false);
    if (pidFile) await run(pgCtl, ['stop', '-D', dir, '-m', 'immediate', '-w', '-t', '30']);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

export async function startCluster(): Promise<ClusterInfo> {
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.mkdir(TEMP_DIR, { recursive: true });
  // embedded-postgres writes a password file to os.tmpdir() during initdb.
  process.env.TEMP = TEMP_DIR;
  process.env.TMP = TEMP_DIR;
  const pgCtl = await pgCtlPath();
  await cleanEarlierRuns(pgCtl);

  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const port = await freePort();
  const dataDir = path.join(DATA_ROOT, `run-${Date.now()}`);
  const logs: string[] = [];
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: ROLES.superuser,
    password: ROLES.superuser,
    authMethod: 'scram-sha-256',
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--no-sync'],
    postgresFlags: [
      '-c', 'listen_addresses=127.0.0.1',
      '-c', 'fsync=off',
      '-c', 'synchronous_commit=off',
      '-c', 'full_page_writes=off',
      '-c', 'max_connections=300',
    ],
    onLog: (m: unknown) => logs.push(String(m)),
    onError: (m: unknown) => logs.push(`[error] ${String(m)}`),
  });
  try {
    await pg.initialise();
    await pg.start();
  } catch (error) {
    console.error(logs.join('\n'));
    throw error;
  }
  const info = { port, dataDir };
  const su = postgres({ host: '127.0.0.1', port, user: ROLES.superuser, password: ROLES.superuser, database: 'postgres', max: 1, onnotice: () => {} });
  try {
    await su.unsafe(ROLES_SQL);
  } finally {
    await su.end();
  }
  running = { pg: pg as never, info, pgCtl };
  await fs.writeFile(INFO_FILE, JSON.stringify(info));
  process.env[ENV_KEY] = JSON.stringify(info);
  return info;
}

/** Stops the cluster with the bundled pg_ctl (embedded-postgres' own stop() is taskkill /f). */
export async function stopCluster(): Promise<void> {
  if (!running) return;
  const { pg, info, pgCtl } = running;
  running = undefined;
  const child = pg.process;
  const exited = child ? new Promise<void>((resolve) => child.once('exit', resolve)) : Promise.resolve();
  const result = await run(pgCtl, ['stop', '-D', info.dataDir, '-m', 'fast', '-w', '-t', '30']);
  if (result.code !== 0) {
    console.error(`pg_ctl stop failed (${result.code}): ${result.out}`);
    await pg.stop();
  }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  await fs.rm(info.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  await fs.rm(INFO_FILE, { force: true });
}

async function clusterInfo(): Promise<ClusterInfo> {
  const fromEnv = process.env[ENV_KEY];
  if (fromEnv) return JSON.parse(fromEnv) as ClusterInfo;
  const fromFile = await fs.readFile(INFO_FILE, 'utf8').catch(() => undefined);
  if (fromFile) return JSON.parse(fromFile) as ClusterInfo;
  throw new Error('No test cluster: run the database tests through `npm test`, which starts one');
}

export interface TestDatabase {
  name: string;
  port: number;
  /** A postgres.js pool logged in as `role` (password = role name). */
  connect(role: string, options?: postgres.Options<Record<string, postgres.PostgresType>>): postgres.Sql;
  /** Runs SQL as the superuser in this database. */
  asSuperuser(text: string): Promise<void>;
  /** Runs SQL as the table owner in this database, as a migration would. */
  migrate(text: string): Promise<void>;
  /** A postgres:// URL for `role`. */
  url(role: string): string;
  drop(): Promise<void>;
}

/** Runs SQL as the superuser in the cluster's `postgres` database, for roles and other cluster-wide objects. */
export async function clusterSql(text: string): Promise<void> {
  const { port } = await clusterInfo();
  const s = postgres({ host: '127.0.0.1', port, user: ROLES.superuser, password: ROLES.superuser, database: 'postgres', max: 1, onnotice: () => {} });
  try {
    await s.unsafe(text);
  } finally {
    await s.end();
  }
}

let counter = 0;

/** Creates a fresh database owned by the table owner. Call `drop()` when the file is done. */
export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const { port } = await clusterInfo();
  const name = `${label}_${process.pid}_${++counter}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const su = (database: string) =>
    postgres({ host: '127.0.0.1', port, user: ROLES.superuser, password: ROLES.superuser, database, max: 1, onnotice: () => {} });
  const admin = su('postgres');
  try {
    await admin.unsafe(`create database ${name} owner ${ROLES.owner}`);
    // Every login may make temporary tables unless this is taken back, and pg-tenant-guard refuses one that can.
    await admin.unsafe(`revoke temporary on database ${name} from public`);
  } finally {
    await admin.end();
  }
  const pools: postgres.Sql[] = [];
  const db: TestDatabase = {
    name,
    port,
    connect(role, options = {}) {
      const sql = postgres({ host: '127.0.0.1', port, user: role, password: role, database: name, max: 4, onnotice: () => {}, ...options });
      pools.push(sql);
      return sql;
    },
    async asSuperuser(text) {
      const s = su(name);
      try {
        await s.unsafe(text);
      } finally {
        await s.end();
      }
    },
    async migrate(text) {
      const s = postgres({ host: '127.0.0.1', port, user: ROLES.owner, password: ROLES.owner, database: name, max: 1, onnotice: () => {} });
      try {
        await s.unsafe(text);
      } finally {
        await s.end();
      }
    },
    url(role) {
      return `postgres://${encodeURIComponent(role)}:${encodeURIComponent(role)}@127.0.0.1:${port}/${name}`;
    },
    async drop() {
      await Promise.all(pools.map((p) => p.end({ timeout: 2 }).catch(() => {})));
      const s = su('postgres');
      try {
        await s.unsafe(`drop database if exists ${name} with (force)`);
      } finally {
        await s.end();
      }
    },
  };
  return db;
}
