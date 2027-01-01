import { pipeline } from 'node:stream/promises';
import type { Readable, Writable } from 'node:stream';
import { from as copyFrom, to as copyTo } from 'pg-copy-streams';
import type { RunLogger } from '../logger.js';
import type { PgClient, PgPool } from '../db/connections.js';
import { qi, qname, truncateSql } from '../identifier.js';

export interface SourceColumn {
  name: string;
  type: string;
  notNull: boolean;
  defaultExpr: string | null;
  identity: string;
}

export interface SourceConstraint {
  name: string;
  type: 'p' | 'u';
  definition: string;
}

export interface SequenceRef {
  sequence: string;
  column: string;
}

export interface SourceTableSpec {
  table: string;
  columns: SourceColumn[];
  constraints: SourceConstraint[];
  sequences: SequenceRef[];
  primaryKey: string[];
}

export interface ExportTableResult {
  table: string;
  status: 'created' | 'upserted' | 'replaced' | 'failed' | 'planned' | 'skipped';
  sourceRows: number | null;
  targetRowsBefore: number | null;
  targetRowsAfter: number | null;
  error?: string;
  durationMs: number;
}

const NEXTVAL_RE = /nextval\('([^']+)'::regclass\)/g;

function normalizeSeqName(raw: string): string {
  const last = raw.split('.').pop() ?? raw;
  return last.replace(/^"|"$/g, '');
}

export function extractSequenceRefs(columns: SourceColumn[]): SequenceRef[] {
  const refs: SequenceRef[] = [];
  for (const col of columns) {
    if (!col.defaultExpr) continue;
    for (const match of col.defaultExpr.matchAll(NEXTVAL_RE)) {
      refs.push({ sequence: normalizeSeqName(match[1]), column: col.name });
    }
  }
  return refs;
}

/** Rewrites nextval('seq'::regclass) to schema-qualified form for the target DDL. */
function qualifyNextval(expr: string, schema = 'public'): string {
  return expr.replace(NEXTVAL_RE, (_m, seq: string) => {
    const name = normalizeSeqName(seq);
    return `nextval('${schema}.${name.replace(/'/g, "''")}'::regclass)`;
  });
}

export async function introspectSourceTable(
  client: PgClient,
  table: string,
  schema = 'public',
): Promise<SourceTableSpec | null> {
  const exists = await client.query(
    `select 1
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p')`,
    [schema, table],
  );
  if ((exists.rowCount ?? 0) === 0) return null;

  const cols = await client.query<{
    attname: string;
    type: string;
    not_null: boolean;
    default_expr: string | null;
    identity: string;
  }>(
    `select a.attname,
            format_type(a.atttypid, a.atttypmod) as type,
            a.attnotnull as not_null,
            pg_get_expr(d.adbin, d.adrelid) as default_expr,
            a.attidentity as identity
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
       left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where n.nspname = $1 and c.relname = $2
        and a.attnum > 0 and not a.attisdropped
      order by a.attnum`,
    [schema, table],
  );

  const cons = await client.query<{ conname: string; contype: 'p' | 'u'; definition: string }>(
    `select con.conname, con.contype::text as contype, pg_get_constraintdef(con.oid) as definition
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relname = $2 and con.contype in ('p', 'u')
      order by case con.contype when 'p' then 1 else 2 end, con.conname`,
    [schema, table],
  );

  const columns: SourceColumn[] = cols.rows.map((r) => ({
    name: r.attname,
    type: r.type,
    notNull: r.not_null,
    defaultExpr: r.default_expr,
    identity: r.identity,
  }));

  const constraints: SourceConstraint[] = cons.rows.map((r) => ({
    name: r.conname,
    type: r.contype,
    definition: r.definition,
  }));

  const pk = constraints.find((c) => c.type === 'p');
  let primaryKey: string[] = [];
  if (pk) {
    const m = /^PRIMARY KEY \(([^)]+)\)/.exec(pk.definition);
    if (m) {
      primaryKey = m[1]
        .split(',')
        .map((c) => c.trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
    }
  }

  return {
    table,
    columns,
    constraints,
    sequences: extractSequenceRefs(columns),
    primaryKey,
  };
}

export function buildTargetTableDDL(spec: SourceTableSpec, schema = 'public'): string {
  const colDefs = spec.columns.map((col) => {
    let def = `  ${qi(col.name)} ${col.type}`;
    if (col.defaultExpr && col.defaultExpr.trim() !== '') {
      def += ` DEFAULT ${qualifyNextval(col.defaultExpr, schema)}`;
    }
    if (col.notNull) def += ' NOT NULL';
    return def;
  });
  const consDefs = spec.constraints.map(
    (c) => `  CONSTRAINT ${qi(c.name)} ${c.definition}`,
  );
  return `CREATE TABLE ${qname(schema, spec.table)} (\n${[...colDefs, ...consDefs].join(',\n')}\n);`;
}

interface CopyOptions {
  schema: string;
  sourceClient: PgClient;
  destClient: PgClient;
  replace: boolean;
}

async function copyTableData(
  spec: SourceTableSpec,
  opts: CopyOptions,
): Promise<{
  sourceRows: number;
  targetRowsBefore: number;
  targetRowsAfter: number;
  mode: 'upserted' | 'replaced';
}> {
  const { schema, sourceClient, destClient, replace } = opts;
  const table = spec.table;
  const columnList = spec.columns.map((c) => qi(c.name)).join(', ');
  const target = qname(schema, table);
  const stage = `_sync_fluent_stage_${table}`;

  const beforeRes = await destClient.query<{ count: string }>(`select count(*)::text as count from ${target}`);
  const targetRowsBefore = Number(beforeRes.rows[0]?.count ?? 0);

  const countRes = await sourceClient.query<{ count: string }>(
    `select count(*)::text as count from ${qname(schema, table)}`,
  );
  const sourceRows = Number(countRes.rows[0]?.count ?? 0);

  // Session-local staging table cloned from the destination table (columns and
  // types only, without constraints/defaults). Dropped automatically on commit.
  await destClient.query(
    `create temp table ${qi(stage)} (like ${target}) on commit drop`,
  );

  const sourceStream = sourceClient.query(
    copyTo(`COPY (SELECT ${columnList} FROM ${qname(schema, table)}) TO STDOUT WITH (FORMAT csv)`),
  ) as unknown as Readable;
  const destStream = destClient.query(
    copyFrom(`COPY ${qi(stage)} (${columnList}) FROM STDIN WITH (FORMAT csv)`),
  ) as unknown as Writable;

  await pipeline(sourceStream, destStream);

  const stageCountRes = await destClient.query<{ count: string }>(
    `select count(*)::text as count from ${qi(stage)}`,
  );
  const stagedRows = Number(stageCountRes.rows[0]?.count ?? 0);
  if (stagedRows !== sourceRows) {
    throw new Error(
      `Row count mismatch for ${table}: source=${sourceRows}, staged=${stagedRows}`,
    );
  }

  let mode: 'upserted' | 'replaced';
  if (replace || spec.primaryKey.length === 0) {
    await destClient.query(`delete from ${target}`);
    await destClient.query(
      `insert into ${target} (${columnList}) select ${columnList} from ${qi(stage)}`,
    );
    mode = 'replaced';
  } else {
    const pk = spec.primaryKey.map(qi).join(', ');
    const nonPk = spec.columns.filter((c) => !spec.primaryKey.includes(c.name));
    const conflictAction =
      nonPk.length === 0
        ? 'do nothing'
        : `do update set ${nonPk.map((c) => `${qi(c.name)} = excluded.${qi(c.name)}`).join(', ')}`;
    await destClient.query(
      `insert into ${target} (${columnList})
       select ${columnList} from ${qi(stage)}
       on conflict (${pk}) ${conflictAction}`,
    );
    mode = 'upserted';
  }

  // Keep serial/sequence defaults ahead of the loaded max value.
  for (const seq of spec.sequences) {
    const seqName = `${schema}.${qi(seq.sequence)}`;
    await destClient.query(
      `select setval($1::regclass,
                      coalesce((select max(${qi(seq.column)}) from ${target}), 1),
                      (select max(${qi(seq.column)}) is not null from ${target}))`,
      [`${seqName}`],
    );
  }

  const afterRes = await destClient.query<{ count: string }>(`select count(*)::text as count from ${target}`);
  const targetRowsAfter = Number(afterRes.rows[0]?.count ?? 0);
  if (targetRowsAfter < sourceRows) {
    throw new Error(
      `Unexpected row count after load for ${table}: source=${sourceRows}, target=${targetRowsAfter}`,
    );
  }
  return { sourceRows, targetRowsBefore, targetRowsAfter, mode };
}

export interface ExportOptions {
  tables: string[];
  replace: boolean;
  dryRun: boolean;
}

/**
 * Copies the Fluent dictionary tables from source to destination.
 * - creates missing destination tables from the source catalog (columns,
 *   defaults, sequences, PK/UNIQUE constraints; no triggers/FKs/indexes);
 * - streams data with COPY ... TO STDOUT -> COPY ... FROM STDIN (CSV);
 * - upserts by primary key (or replaces content when --replace / no PK).
 */
export async function exportDictionary(
  sourcePool: PgPool,
  destPool: PgPool,
  logger: RunLogger,
  opts: ExportOptions,
): Promise<ExportTableResult[]> {
  const stage = 'dictionary:export';
  const results: ExportTableResult[] = [];
  const sourceClient = await sourcePool.connect();
  const destClient = await destPool.connect();

  try {
    if (!opts.dryRun) {
      // uuid_generate_v4() defaults require uuid-ossp; non-fatal when already present.
      try {
        await destClient.query('create extension if not exists "uuid-ossp"');
      } catch (err) {
        await logger.warn(stage, 'Could not ensure extension "uuid-ossp" before dictionary export', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const table of opts.tables) {
      const started = Date.now();
      try {
        const spec = await introspectSourceTable(sourceClient, table);
        if (!spec) {
          throw new Error(`Source dictionary table public.${table} does not exist.`);
        }

        const targetExists = await destClient.query(
          `select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relname = $1 and c.relkind in ('r', 'p')`,
          [table],
        );
        const exists = (targetExists.rowCount ?? 0) > 0;

        if (opts.dryRun) {
          const srcCount = await sourceClient.query<{ count: string }>(
            `select count(*)::text as count from ${qname('public', table)}`,
          );
          const sourceRows = Number(srcCount.rows[0]?.count ?? 0);
          let targetRowsBefore: number | null = null;
          if (exists) {
            const r = await destClient.query<{ count: string }>(
              `select count(*)::text as count from ${qname('public', table)}`,
            );
            targetRowsBefore = Number(r.rows[0]?.count ?? 0);
          }
          const ddl = exists
            ? `-- table exists: ${opts.replace ? 'delete + insert' : spec.primaryKey.length ? `upsert on (${spec.primaryKey.join(', ')})` : 'delete + insert (no PK)'}\n` +
              `INSERT INTO ${qname('public', table)} (${spec.columns.map((c) => qi(c.name)).join(', ')}) SELECT ... FROM staging;`
            : buildTargetTableDDL(spec);
          await logger.info(stage, `[dry-run] would ${exists ? 'load' : 'create and load'} ${table}`, {
            objectType: 'dictionary-table',
            objectName: table,
            sql: ddl,
            durationMs: Date.now() - started,
          });
          results.push({
            table,
            status: 'planned',
            sourceRows,
            targetRowsBefore,
            targetRowsAfter: null,
            durationMs: Date.now() - started,
          });
          continue;
        }

        // Destination transaction for this table.
        await destClient.query('BEGIN');
        try {
          for (const seq of spec.sequences) {
            await destClient.query(
              `create sequence if not exists ${qname('public', seq.sequence)}`,
            );
          }
          if (!exists) {
            const ddl = buildTargetTableDDL(spec);
            await logger.debug(stage, `Creating destination table ${table}`, {
              objectType: 'dictionary-table',
              objectName: table,
              sql: ddl,
            });
            await destClient.query(ddl);
          }

          await sourceClient.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
          let copied: {
            sourceRows: number;
            targetRowsBefore: number;
            targetRowsAfter: number;
            mode: 'upserted' | 'replaced';
          };
          try {
            copied = await copyTableData(spec, {
              schema: 'public',
              sourceClient,
              destClient,
              replace: opts.replace,
            });
            await sourceClient.query('COMMIT');
          } catch (err) {
            try {
              await sourceClient.query('ROLLBACK');
            } catch {
              /* ignore rollback failure; connection is discarded below if broken */
            }
            throw err;
          }

          await destClient.query('COMMIT');

          const durationMs = Date.now() - started;
          await logger.success(
            stage,
            `${exists ? copied.mode : 'created'}: ${table} (${copied.sourceRows} rows, target before=${copied.targetRowsBefore})`,
            {
              objectType: 'dictionary-table',
              objectName: table,
              durationMs,
            },
          );
          results.push({
            table,
            status: exists ? copied.mode : 'created',
            sourceRows: copied.sourceRows,
            targetRowsBefore: copied.targetRowsBefore,
            targetRowsAfter: copied.targetRowsAfter,
            durationMs,
          });
        } catch (err) {
          try {
            await destClient.query('ROLLBACK');
          } catch {
            /* ignore */
          }
          throw err;
        }
      } catch (err) {
        const durationMs = Date.now() - started;
        const message = err instanceof Error ? err.message : String(err);
        await logger.error(stage, `Failed to export dictionary table ${table}`, {
          objectType: 'dictionary-table',
          objectName: table,
          error: message,
          durationMs,
        });
        results.push({
          table,
          status: 'failed',
          sourceRows: null,
          targetRowsBefore: null,
          targetRowsAfter: null,
          error: message,
          durationMs,
        });
      }
    }
  } finally {
    sourceClient.release();
    destClient.release();
  }

  const planned = results.filter((r) => r.status === 'planned').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  await logger.info(
    stage,
    `Dictionary export finished: ${results.length} tables, planned=${planned}, failed=${failed}`,
  );
  return results;
}
