// The test service: folders and notes in a household, run by the real
// command runner against the test cluster's Postgres. Handlers never name
// the tenant: the tables' defaults and policies supply it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql, TransactionSql } from 'postgres';
import { IDEMPOTENCY_KEY_TABLE_SQL, badInput, createCommandRunner, declaredError, loadTypeDefs, newId, type CommandRunner, type Handler } from 'graphql-command-runner';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_FILES = [path.join(here, 'framework.graphql'), path.join(here, 'schema.graphql')];
export const SERVICE_NAME = 'notes';

export function migration(serviceLogin: string): string {
  return `
CREATE TABLE folder (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE note (
  tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid,
  id uuid NOT NULL,
  body text NOT NULL,
  colour text NOT NULL,
  folder_id uuid NOT NULL,
  also_in uuid[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, body)
);
ALTER TABLE folder ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON folder AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON folder USING (true);
ALTER TABLE note ENABLE ROW LEVEL SECURITY;
ALTER TABLE note FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON note AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON note USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON folder, note TO ${serviceLogin};
${IDEMPOTENCY_KEY_TABLE_SQL.replaceAll(':service_login', serviceLogin)}
`;
}

interface NoteRow {
  id: string;
  body: string;
  colour: string;
  folder_id: string;
  also_in: string[];
}

const NOTE_COLUMNS = 'id, body, colour, folder_id, also_in';

// The runner checks a result against the whole schema type, so each linked
// folder is loaded in full even though only its ID is sent.
async function toNote(tx: TransactionSql, row: NoteRow) {
  const folders = await tx<{ id: string; name: string }[]>`select id, name from folder where id = any(${[row.folder_id, ...row.also_in]}::uuid[])`;
  const folder = (id: string) => folders.find((f) => f.id === id)!;
  return { id: row.id, body: row.body, colour: row.colour, folder: folder(row.folder_id), alsoIn: row.also_in.map(folder), excerpt: row.body.slice(0, 3) };
}

async function noteById(tx: TransactionSql, id: string) {
  const [row] = await tx.unsafe<NoteRow[]>(`select ${NOTE_COLUMNS} from note where id = $1`, [id]);
  return row ? toNote(tx, row) : null;
}

/** How many times each handler ran. */
export const runs = new Map<string, number>();

const handlers: Record<string, Handler> = {
  echo({ args }) {
    const filter = args.filter as { min?: number; name?: string; colours?: string[] } | null | undefined;
    return {
      ...args,
      given: Object.keys(args).sort(),
      filter: filter ? { min: filter.min ?? null, name: filter.name ?? null, colours: filter.colours ?? null } : filter,
    };
  },
  shout({ args }) {
    return String(args.text).toUpperCase();
  },
  note({ tx, args }) {
    return noteById(tx, args.id);
  },
  async notes({ tx }) {
    const rows = await tx.unsafe<NoteRow[]>(`select ${NOTE_COLUMNS} from note order by id`);
    return Promise.all(rows.map((row) => toNote(tx, row)));
  },
  adminReport() {
    return 'all good';
  },
  refuse() {
    throw badInput('That text is refused.');
  },
  explode() {
    throw new Error('secret internal detail: /srv/app/handler.ts line 42');
  },
  noTags() {
    return null;
  },
  async addFolder({ tx, args }) {
    const id = newId();
    await tx`insert into folder (id, name) values (${id}, ${args.name})`;
    return { folder: { id, name: args.name } };
  },
  async addNote({ tx, args }) {
    const [folder] = await tx`select id from folder where id = ${args.folderId}`;
    if (!folder) return { note: null, errors: [declaredError('NotFound', { message: 'No folder has that ID.' })] };
    const id = newId();
    const inserted = await tx`
      insert into note (id, body, colour, folder_id, also_in)
      values (${id}, ${args.body}, ${args.colour}, ${args.folderId}, ${args.alsoInIds ?? []}::uuid[])
      on conflict do nothing returning id`;
    if (inserted.length === 0) {
      const [existing] = await tx.unsafe<NoteRow[]>(`select ${NOTE_COLUMNS} from note where body = $1`, [args.body]);
      return { note: null, errors: [declaredError('BodyTaken', { message: 'A note with that body exists.', note: await toNote(tx, existing!) })] };
    }
    return { note: await noteById(tx, id) };
  },
  async renameFolder({ tx, args }) {
    const [row] = await tx`update folder set name = ${args.name} where id = ${args.id} returning id, name`;
    if (!row) return { folder: null, errors: [declaredError('NotFound', { message: 'No folder has that ID.' })] };
    return { folder: row };
  },
};

const counted = Object.fromEntries(
  Object.entries(handlers).map(([name, handler]) => [
    name,
    ((context) => {
      runs.set(name, (runs.get(name) ?? 0) + 1);
      return handler(context);
    }) as Handler,
  ]),
);

export async function createRunner(sql: Sql, logger?: { error(m: string, d?: unknown): void; warn(m: string, d?: unknown): void }): Promise<CommandRunner> {
  return createCommandRunner({ typeDefs: await loadTypeDefs(SCHEMA_FILES), handlers: counted, sql, serviceName: SERVICE_NAME, ...(logger ? { logger } : {}) });
}
