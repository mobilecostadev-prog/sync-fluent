import pg from 'pg';
import type { AppConfig } from '../config.js';

const { Pool } = pg;

export type PgPool = pg.Pool;
export type PgClient = pg.PoolClient;
export type QueryResultRow = pg.QueryResultRow;

export function createPool(
  url: string,
  role: 'source' | 'destination',
  cfg: Pick<AppConfig, 'pgConnectTimeoutMs' | 'pgStatementTimeoutMs'>,
): PgPool {
  const pool = new Pool({
    connectionString: url,
    max: role === 'source' ? 4 : 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: cfg.pgConnectTimeoutMs,
    // NOTE: `query_timeout` is intentionally not set here. pg creates a
    // client-side timer per query for it, and COPY streams (pg-copy-streams)
    // never clear that timer, which kept the Node process alive for the whole
    // timeout (e.g. 210s) after every dictionary export. Server-side
    // `statement_timeout` already cancels slow statements.
    statement_timeout: cfg.pgStatementTimeoutMs,
    application_name: `sync-fluent:${role}`,
  });
  pool.on('error', () => {
    // Idle client errors are surfaced when the client is used again.
  });
  return pool;
}

export async function withClient<T>(
  pool: PgPool,
  fn: (client: PgClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export interface ServerInfo {
  version: string;
  database: string;
  schema: string;
  user: string;
  serverAddr: string | null;
  serverPort: number | null;
}

export async function serverInfo(client: PgClient): Promise<ServerInfo> {
  const res = await client.query<{
    version: string;
    database: string;
    schema: string;
    user: string;
    addr: string | null;
    port: number | null;
  }>(`
    select current_setting('server_version') || ' (' || version() || ')' as version,
           current_database() as database,
           current_schema() as schema,
           current_user as "user",
           inet_server_addr()::text as addr,
           inet_server_port() as port
  `);
  const r = res.rows[0];
  return {
    version: r.version,
    database: r.database,
    schema: r.schema,
    user: r.user,
    serverAddr: r.addr,
    serverPort: r.port,
  };
}

export async function relationExists(
  client: PgClient,
  schema: string,
  name: string,
  kinds: string[] = ['r', 'p'],
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and c.relkind = any($3::char[])
      limit 1`,
    [schema, name, kinds],
  );
  return res.rowCount === 1;
}

export async function tableExists(client: PgClient, schema: string, name: string): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p')
      limit 1`,
    [schema, name],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Names of the columns that already exist in a destination table (lower case). */
export async function fetchExistingColumns(
  client: PgClient,
  schema: string,
  table: string,
): Promise<string[]> {
  const res = await client.query<{ column_name: string }>(
    `select column_name
       from information_schema.columns
      where table_schema = $1 and table_name = $2
      order by ordinal_position`,
    [schema, table],
  );
  return res.rows.map((r) => r.column_name.toLowerCase());
}

export async function functionExists(
  client: PgClient,
  schema: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = $1 and p.proname = $2
      limit 1`,
    [schema, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function triggerExists(
  client: PgClient,
  schema: string,
  table: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and t.tgname = $3 and not t.tgisinternal
      limit 1`,
    [schema, table, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function typeExists(
  client: PgClient,
  schema: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_type t
       join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = $1 and t.typname = $2
      limit 1`,
    [schema, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function sequenceExists(
  client: PgClient,
  schema: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and c.relkind = 'S'
      limit 1`,
    [schema, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function indexExists(client: PgClient, schema: string, name: string): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and c.relkind = 'i'
      limit 1`,
    [schema, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function constraintExists(
  client: PgClient,
  schema: string,
  table: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and con.conname = $3
      limit 1`,
    [schema, table, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function viewOrMatviewExists(
  client: PgClient,
  schema: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and c.relkind in ('v', 'm')
      limit 1`,
    [schema, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function operatorExists(
  client: PgClient,
  schema: string,
  name: string,
  leftType: string,
  rightType: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_operator po
       join pg_namespace pn on pn.oid = po.oprnamespace
       join pg_type pl on pl.oid = po.oprleft
       join pg_type pr on pr.oid = po.oprright
      where pn.nspname = $1 and po.oprname = $2
        and pl.typname = $3 and pr.typname = $4
      limit 1`,
    [schema, name, leftType, rightType],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function ruleExists(
  client: PgClient,
  schema: string,
  table: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_rules
      where schemaname = $1 and tablename = $2 and rulename = $3
      limit 1`,
    [schema, table, name],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function domainExists(
  client: PgClient,
  schema: string,
  name: string,
): Promise<boolean> {
  const res = await client.query(
    `select 1
       from pg_type t
       join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = $1 and t.typname = $2 and t.typtype = 'd'
      limit 1`,
    [schema, name],
  );
  return (res.rowCount ?? 0) > 0;
}
