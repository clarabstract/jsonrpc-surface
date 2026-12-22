// The test service: folders and notes in a household, run by the real
// command runner against the test cluster's Postgres. Handlers never name
// the tenant: the tables' defaults and policies supply it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sql, TransactionSql } from 'postgres';
import { BadInputError, IDEMPOTENCY_KEY_TABLE_SQL, createCommandRunner, newId, type CommandRunner, type FailureRecord, type Handler } from 'graphql-command-runner';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVICE_NAME = 'notes';
const SCHEMA = fs.readFileSync(path.join(here, 'schema.graphql'), 'utf8');
const ENTITY_SPECS = fs.readdirSync(path.join(here, 'entities')).map((file) => fs.readFileSync(path.join(here, 'entities', file), 'utf8'));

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
${IDEMPOTENCY_KEY_TABLE_SQL}
GRANT SELECT, INSERT, UPDATE ON idempotency_key TO ${serviceLogin};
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

// A link is given as the linked folder's ID.
function toNote(row: NoteRow) {
  return { id: row.id, body: row.body, colour: row.colour, folder: row.folder_id, alsoIn: row.also_in };
}

async function noteById(tx: TransactionSql, id: string) {
  const [row] = await tx.unsafe<NoteRow[]>(`select ${NOTE_COLUMNS} from note where id = $1`, [id]);
  return row ? toNote(row) : null;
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
    return rows.map(toNote);
  },
  adminReport() {
    return 'all good';
  },
  refuse() {
    throw new BadInputError('That text is refused.');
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
    if (!folder) return { note: null, errors: [{ __typename: 'NotFound', message: 'No folder has that ID.' }] };
    const id = newId();
    const inserted = await tx`
      insert into note (id, body, colour, folder_id, also_in)
      values (${id}, ${args.body}, ${args.colour}, ${args.folderId}, ${args.alsoInIds ?? []}::uuid[])
      on conflict do nothing returning id`;
    if (inserted.length === 0) {
      const [existing] = await tx.unsafe<NoteRow[]>(`select ${NOTE_COLUMNS} from note where body = $1`, [args.body]);
      return { note: null, errors: [{ __typename: 'BodyTaken', message: 'A note with that body exists.', note: toNote(existing!) }] };
    }
    return { note: await noteById(tx, id) };
  },
  async renameFolder({ tx, args }) {
    const [row] = await tx`update folder set name = ${args.name} where id = ${args.id} returning id, name`;
    if (!row) return { folder: null, errors: [{ __typename: 'NotFound', message: 'No folder has that ID.' }] };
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

/** Every failure the runners logged. */
export const failures: FailureRecord[] = [];

export function createRunner(sql: Sql): Promise<CommandRunner> {
  return createCommandRunner({
    name: SERVICE_NAME,
    schema: SCHEMA,
    entitySpecs: ENTITY_SPECS,
    handlers: counted,
    sql,
    logFailure: (failure) => failures.push(failure),
  });
}
