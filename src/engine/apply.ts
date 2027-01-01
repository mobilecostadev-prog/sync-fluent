import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, STAGE_ORDER, type AppConfig, type StageName } from '../config.js';
import type { PgClient, PgPool } from '../db/connections.js';
import {
  constraintExists,
  domainExists,
  fetchExistingColumns,
  functionExists,
  indexExists,
  operatorExists,
  ruleExists,
  sequenceExists,
  tableExists,
  triggerExists,
  typeExists,
  viewOrMatviewExists,
} from '../db/connections.js';
import { qi, formatDuration, physicalRoutineName, physicalSequenceName, physicalTableName } from '../identifier.js';
import type { RunLogger } from '../logger.js';
import {
  buildAddColumnDDL,
  buildCompositeTypeDDL,
  buildConstraintDDL,
  buildConstraintName,
  buildConstraintTableName,
  buildDomainDDL,
  buildFkTableName,
  buildIndexDDL,
  buildIndexName,
  buildOperatorDDL,
  buildRuleDDL,
  buildRuleName,
  buildSequenceDDL,
  buildTableDDL,
  buildTableGrantDDL,
  buildTriggerDDL,
  buildTriggerFunctionName,
  buildTriggerTableName,
  sequenceRowName,
} from './ddl.js';
import {
  fetchCompositeTypes,
  fetchConstraints,
  fetchDomains,
  fetchIndexes,
  fetchOperators,
  fetchRoutineByName,
  fetchRoutines,
  fetchRules,
  fetchSequences,
  fetchTables,
  fetchTriggerDefinitions,
  type ConstraintRow,
  type IndexRow,
  type RuleRow,
  type RoutineRow,
  type TableDefinition,
  type TriggerDefinitionRow,
} from './metadata.js';
import {
  findLeftoverMarkers,
  loadResolver,
  transpile,
  type DictionaryResolver,
} from './transpiler.js';

export interface ApplyOptions {
  dryRun: boolean;
  /** Subset/order of stages to run; defaults to all stages in STAGE_ORDER. */
  stages?: StageName[];
  withRoutines?: boolean;
  failFast?: boolean;
  /**
   * Optional source pool used only in dry-run mode when the destination does
   * not yet contain the dictionary tables (e.g. `run --dry-run` on an empty DB).
   */
  fallbackMetadataPool?: PgPool;
  /**
   * Maximum number of objects created in parallel within a stage. Stages still
   * run sequentially (dependencies between stages), but objects inside a stage
   * are created concurrently. Default: 4. Set to 1 for sequential execution.
   */
  concurrency?: number;
}

export interface StageIssue {
  objectType: string;
  objectName: string;
  message: string;
}

export interface StageSummary {
  stage: StageName;
  durationMs: number;
  planned: number;
  created: number;
  skipped: number;
  failed: number;
  warnings: number;
  errors: StageIssue[];
  warningsList: string[];
  aborted?: boolean;
}

export interface ApplySummary {
  dryRun: boolean;
  withRoutines: boolean;
  stages: StageSummary[];
  totals: {
    planned: number;
    created: number;
    skipped: number;
    failed: number;
    warnings: number;
  };
}

class StageAbort extends Error {
  constructor() {
    super('stage aborted due to --fail-fast');
    this.name = 'StageAbort';
  }
}

/**
 * Executes `items` with at most `concurrency` in-flight promises at a time.
 * Individual rejections are captured and returned as failures; they do not
 * cancel other items.
 */
async function withConcurrency<T, R>(
  items: T[],
  processor: (item: T) => Promise<R>,
  concurrency: number,
): Promise<{ ok: R[]; failed: { item: T; error: unknown }[] }> {
  const ok: R[] = [];
  const failed: { item: T; error: unknown }[] = [];
  const queue = [...items];
  const workers: Promise<void>[] = [];

  const runWorker = async () => {
    while (queue.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const item = queue.shift()!;
      try {
        const result = await processor(item);
        ok.push(result);
      } catch (err) {
        failed.push({ item, error: err });
      }
    }
  };

  const n = Math.max(1, Math.min(concurrency, items.length));
  for (let i = 0; i < n; i += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return { ok, failed };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const pgErr = err as Error & { detail?: string; hint?: string; code?: string };
    const parts = [pgErr.message];
    if (pgErr.code) parts.push(`[code ${pgErr.code}]`);
    if (pgErr.detail) parts.push(`DETAIL: ${pgErr.detail}`);
    if (pgErr.hint) parts.push(`HINT: ${pgErr.hint}`);
    return parts.join(' ');
  }
  return String(err);
}

class StageRun {
  created = 0;
  skipped = 0;
  planned = 0;
  failed = 0;
  warnings = 0;
  readonly errors: StageIssue[] = [];
  readonly warningsList: string[] = [];
  private spCounter = 0;
  private txActive = false;

  constructor(
    readonly client: PgClient,
    readonly logger: RunLogger,
    readonly stage: StageName,
    readonly dryRun: boolean,
    readonly failFast: boolean,
    /** Pool used to obtain separate clients for parallel object creation. */
    readonly pool?: PgPool,
    /** Max objects created in parallel within this stage (default 4). */
    readonly concurrency: number = 4,
  ) {}

  async begin(): Promise<void> {
    if (this.dryRun) return;
    await this.client.query('BEGIN');
    this.txActive = true;
  }

  async commit(): Promise<void> {
    if (!this.txActive) return;
    await this.client.query('COMMIT');
    this.txActive = false;
  }

  async rollback(): Promise<void> {
    if (!this.txActive) return;
    try {
      await this.client.query('ROLLBACK');
    } catch {
      /* connection may already be broken */
    }
    this.txActive = false;
  }

  private nextSp(): string {
    this.spCounter += 1;
    return `sp_${this.stage}_${this.spCounter}`;
  }

  private async rollbackTo(sp: string): Promise<void> {
    try {
      await this.client.query(`rollback to savepoint ${sp}`);
      await this.client.query(`release savepoint ${sp}`);
    } catch {
      // If the savepoint could not be restored, abandon the whole stage tx.
      await this.rollback();
    }
  }

  /** Runs a read query inside its own savepoint so an error never poisons the stage tx. */
  async tryQuery<T>(fn: () => Promise<T>): Promise<T> {
    const sp = this.nextSp();
    await this.client.query(`savepoint ${sp}`);
    try {
      const result = await fn();
      await this.client.query(`release savepoint ${sp}`);
      return result;
    } catch (err) {
      await this.rollbackTo(sp);
      throw err;
    }
  }

  async skip(objectType: string, objectName: string, reason: string): Promise<void> {
    this.skipped += 1;
    await this.logger.info(this.stage, `skipped ${objectType} ${objectName}: ${reason}`, {
      objectType,
      objectName,
    });
  }

  /** Skips an object for a noteworthy reason (reported as a warning). */
  async warnSkip(objectType: string, objectName: string, reason: string): Promise<void> {
    this.skipped += 1;
    this.warnings += 1;
    this.warningsList.push(`${objectName}: ${reason}`);
    await this.logger.warn(this.stage, `skipped ${objectType} ${objectName}: ${reason}`, {
      objectType,
      objectName,
    });
  }

  async recordFailure(
    objectType: string,
    objectName: string,
    err: unknown,
    sql?: string,
  ): Promise<void> {
    const message = errorMessage(err);
    this.failed += 1;
    this.errors.push({ objectType, objectName, message });
    await this.logger.error(this.stage, `failed ${objectType} ${objectName}`, {
      objectType,
      objectName,
      error: message,
      sql,
    });
  }

  async applyObject(
    objectType: string,
    objectName: string,
    statements: string[],
    opts: { message?: string; verify?: () => Promise<string | null> } = {},
  ): Promise<boolean> {
    const sql = statements.join('\n');
    if (this.dryRun) {
      this.planned += 1;
      await this.logger.info(
        this.stage,
        opts.message ? `[dry-run] ${opts.message}` : `[dry-run] would create ${objectType} ${objectName}`,
        { objectType, objectName, sql },
      );
      return true;
    }
    if (!this.txActive) throw new Error('stage transaction is not active');
    const sp = this.nextSp();
    await this.client.query(`savepoint ${sp}`);
    try {
      for (const stmt of statements) {
        await this.client.query(stmt);
      }
      if (opts.verify) {
        const problem = await opts.verify();
        if (problem) throw new Error(problem);
      }
      await this.client.query(`release savepoint ${sp}`);
    } catch (err) {
      await this.rollbackTo(sp);
      await this.recordFailure(objectType, objectName, err, sql);
      if (this.failFast) throw new StageAbort();
      return false;
    }
    this.created += 1;
    await this.logger.success(this.stage, opts.message ?? `created ${objectType} ${objectName}`, {
      objectType,
      objectName,
      sql,
    });
    return true;
  }

  /** Creates a single object in its own transaction using a separate pool client,
   *  safe for concurrent execution. Does not use the stage savepoint. */
  async applyObjectParallel(
    objectType: string,
    objectName: string,
    statements: string[],
    opts: { message?: string; verify?: () => Promise<string | null> } = {},
  ): Promise<boolean> {
    const sql = statements.join('\n');
    if (this.dryRun) {
      this.planned += 1;
      await this.logger.info(
        this.stage,
        opts.message ? `[dry-run] ${opts.message}` : `[dry-run] would create ${objectType} ${objectName}`,
        { objectType, objectName, sql },
      );
      return true;
    }
    if (!this.pool) throw new Error('parallel execution requires a pool');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      try {
        for (const stmt of statements) {
          await client.query(stmt);
        }
        if (opts.verify) {
          const problem = await opts.verify();
          if (problem) throw new Error(problem);
        }
        await client.query('COMMIT');
        this.created += 1;
        await this.logger.success(this.stage, opts.message ?? `created ${objectType} ${objectName}`, {
          objectType,
          objectName,
          sql,
        });
        return true;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* connection may already be broken */
        }
        await this.recordFailure(objectType, objectName, err, sql);
        if (this.failFast) throw new StageAbort();
        return false;
      }
    } finally {
      client.release();
    }
  }
}

export interface StageContext {
  cfg: AppConfig;
  resolver: DictionaryResolver;
  /** Destination client where DDL and existence checks run. */
  client: PgClient;
  /** Client that owns the dictionary tables (destination, or source during a dry-run fallback). */
  meta: PgClient;
}

function ensureTrailingSemicolon(sql: string): string {
  const trimmed = sql.replace(/^\uFEFF/, '').trimEnd();
  if (trimmed.endsWith(';')) return trimmed;
  return `${trimmed};`;
}

function readImportDir(subdir: 'funcs' | 'views'): { file: string; sql: string }[] {
  const dir = path.join(PACKAGE_ROOT, 'sql', 'imports', subdir);
  return readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.sql'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((file) => ({
      file,
      sql: ensureTrailingSemicolon(readFileSync(path.join(dir, file), 'utf8')),
    }));
}

async function extensionExists(client: PgClient, name: string): Promise<boolean> {
  const res = await client.query(`select 1 from pg_extension where extname = $1`, [name]);
  return (res.rowCount ?? 0) > 0;
}

async function extensionAvailable(client: PgClient, name: string): Promise<boolean> {
  const res = await client.query(`select 1 from pg_available_extensions where name = $1`, [name]);
  return (res.rowCount ?? 0) > 0;
}

/**
 * State of standalone `lo` objects created by older versions of this tool
 * (public.lo domain and public.lo_oid/lo_manage functions) that would block
 * `CREATE EXTENSION lo`. Safe to replace only when no other object depends on
 * the standalone domain or lo_oid function.
 */
async function standaloneLoState(client: PgClient): Promise<{
  anyTypeExists: boolean;
  domainExists: boolean;
  loOidExists: boolean;
  safeToReplace: boolean;
}> {
  const res = await client.query<{
    type_kind: string;
    lo_oid_exists: boolean;
    domain_deps: number;
    fn_deps: number;
  }>(`
    with types as (
      select t.oid, t.typtype::text as typtype
        from pg_type t
        join pg_namespace n on n.oid = t.typnamespace
       where n.nspname = 'public' and t.typname = 'lo'
    ), fns as (
      select p.oid
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'lo_oid' and p.pronargs = 1
    )
    select
      coalesce((select typtype from types limit 1), '') as type_kind,
      exists (select 1 from fns) as lo_oid_exists,
      (select count(*)
         from pg_depend d
        where d.refobjid in (select oid from types where typtype = 'd')
          and d.deptype in ('n', 'a')
          and not (d.classid = 'pg_proc'::regclass and d.objid in (select oid from fns))
      )::int as domain_deps,
      (select count(*)
         from pg_depend d
        where d.refobjid in (select oid from fns)
          and d.deptype in ('n', 'a')
      )::int as fn_deps
  `);
  const row = res.rows[0]!;
  const typeKind = row.type_kind ?? '';
  const domainExists = typeKind === 'd';
  const domainDeps = Number(row.domain_deps ?? 0);
  const fnDeps = Number(row.fn_deps ?? 0);
  return {
    anyTypeExists: typeKind !== '',
    domainExists,
    loOidExists: Boolean(row.lo_oid_exists),
    safeToReplace: domainExists && domainDeps === 0 && fnDeps === 0,
  };
}

async function stagePrereqs(run: StageRun, ctx: StageContext): Promise<void> {
  const { client } = run;

  // Extensions: plpgsql, uuid-ossp, pgcrypto (Delphi CheckExtensions).
  for (const ext of ['plpgsql', 'uuid-ossp', 'pgcrypto']) {
    if (await extensionExists(client, ext)) {
      await run.skip('extension', ext, 'already installed');
      continue;
    }
    await run.applyObject('extension', ext, [`create extension if not exists "${ext}";`], {
      message: `installed extension ${ext}`,
    });
  }

  // Prefer the trusted `lo` extension: it creates the `lo` domain, `lo_oid`
  // and `lo_manage` (LANGUAGE C). Managed PostgreSQL (e.g. Supabase) does not
  // let the application role run `CREATE FUNCTION ... LANGUAGE c` directly,
  // but allows installing trusted extensions.
  let loExtensionProvidesLo = false;
  if (!(await functionExists(client, 'public', 'lo_manage')) && !(await extensionExists(client, 'lo'))) {
    if (await extensionAvailable(client, 'lo')) {
      const standalone = await standaloneLoState(client);
      if (!standalone.anyTypeExists && !standalone.loOidExists) {
        loExtensionProvidesLo = await run.applyObject(
          'extension',
          'lo',
          [`create extension if not exists "lo" with schema public;`],
          { message: 'installed extension lo (domain lo, lo_oid and lo_manage)' },
        );
      } else if (standalone.safeToReplace) {
        loExtensionProvidesLo = await run.applyObject(
          'extension',
          'lo',
          [
            `drop function if exists public.lo_oid(public.lo);`,
            `drop domain if exists public.lo;`,
            `create extension if not exists "lo" with schema public;`,
          ],
          { message: 'installed extension lo replacing standalone lo domain/functions' },
        );
      }
    }
  }

  // `lo` domain used by legacy large-object columns.
  const loDomain = (await domainExists(client, 'public', 'lo')) || (await typeExists(client, 'public', 'lo'));
  if (loExtensionProvidesLo) {
    await run.skip('domain', 'lo', 'created by lo extension');
  } else if (loDomain) {
    await run.skip('domain', 'lo', 'already exists');
  } else {
    await run.applyObject('domain', 'lo', ['create domain public.lo as oid;']);
  }

  // Functions from System\Imports\funcs (always CREATE OR REPLACE, as CheckFunc does).
  for (const { file, sql } of readImportDir('funcs')) {
    await run.applyObject('function', file, [sql], { message: `applied function import ${file}` });
  }

  // lo_oid / lo_manage helper functions. When the lo extension was installed
  // above they already exist; the manual definitions remain as fallback for
  // PostgreSQL installations without the extension (typically running as
  // superuser, which is allowed to create LANGUAGE c functions).
  if (loExtensionProvidesLo) {
    await run.skip('function', 'lo_oid', 'created by lo extension');
  } else if (await functionExists(client, 'public', 'lo_oid')) {
    await run.skip('function', 'lo_oid', 'already exists');
  } else {
    await run.applyObject(
      'function',
      'lo_oid',
      [
        `create or replace function public.lo_oid(public.lo) returns pg_catalog.oid ` +
          `as 'select $1::pg_catalog.oid' language sql strict immutable;`,
      ],
      { message: 'created or replaced function public.lo_oid(public.lo)' },
    );
  }
  if (loExtensionProvidesLo) {
    await run.skip('function', 'lo_manage', 'created by lo extension');
  } else if (await functionExists(client, 'public', 'lo_manage')) {
    await run.skip('function', 'lo_manage', 'already exists');
  } else {
    await run.applyObject(
      'function',
      'lo_manage',
      [
        `create or replace function public.lo_manage() returns pg_catalog.trigger ` +
          `as '$libdir/lo' language c;`,
      ],
      { message: 'created or replaced function public.lo_manage()' },
    );
  }

  // Catalog views from System\Imports\views (Delphi CheckSysViews).
  for (const { file, sql } of readImportDir('views')) {
    await run.applyObject('view', file, [sql], { message: `applied view import ${file}` });
  }

  // Control tables bootstrapped by Delphi before the dictionary check.
  for (const table of ['mc_version', 'mc_scripts'] as const) {
    if (await tableExists(client, 'public', table)) {
      await run.skip('table', table, 'already exists');
      continue;
    }
    const pk = table === 'mc_version' ? 'pk_mc_version' : 'pk_mc_scripts';
    await run.applyObject(
      'table',
      table,
      [
        `create table public.${qi(table)} (${table === 'mc_version' ? 'version' : 'script'} varchar(30));`,
        `alter table public.${qi(table)} add constraint ${qi(pk)} primary key (${table === 'mc_version' ? 'version' : 'script'});`,
      ],
      { message: `created control table public.${table}` },
    );
  }
}

async function stageTypes(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta } = ctx;
  const types = await fetchCompositeTypes(meta);
  for (const type of types) {
    const name = type.name.trim().toLowerCase();
    try {
      if (await typeExists(client, 'public', name)) {
        await run.skip('type', name, 'already exists');
        continue;
      }
      const sql = buildCompositeTypeDDL(type);
      await run.applyObject('type', name, [sql]);
    } catch (err) {
      await run.recordFailure('type', name, err);
    }
  }
}

async function stageDomains(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta } = ctx;
  const domains = await fetchDomains(meta);
  for (const domain of domains) {
    const name = domain.domain_name.trim().toLowerCase();
    try {
      // Delphi checks pg_type.typname only (any type kind).
      if (await typeExists(client, 'public', name)) {
        await run.skip('domain', name, 'already exists');
        continue;
      }
      const sql = buildDomainDDL(domain);
      await run.applyObject('domain', name, [sql]);
    } catch (err) {
      await run.recordFailure('domain', name, err);
    }
  }
}

async function stageTables(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg } = ctx;
  const tables = await fetchTables(meta);

  // Phase 1 (sequential): existence checks on the stage client.
  const tasks: Array<{
    table: TableDefinition;
    name: string;
    kind: 'create' | 'alter';
    statements: string[];
    message: string;
  }> = [];
  for (const table of tables) {
    const name = physicalTableName(table.codtable, table.modo, cfg);
    if (await tableExists(client, 'public', name)) {
      // UpdateTables subset (Delphi import pipeline): columns declared in
      // ss012 but missing from the destination table are added with
      // ALTER TABLE ... ADD COLUMN. Columns are never dropped or retyped.
      const existing = await run.tryQuery(() => fetchExistingColumns(client, 'public', name));
      const have = new Set(existing);
      const missing = table.columns.filter(
        (col) => !have.has(col.columnname.trim().toLowerCase()),
      );
      if (missing.length === 0) {
        await run.skip('table', name, 'already exists, no missing columns');
        continue;
      }
      const statements = missing.map((col) => buildAddColumnDDL(name, col));
      const grant = buildTableGrantDDL(name, cfg.role);
      if (grant) statements.push(grant);
      tasks.push({
        table,
        name,
        kind: 'alter',
        statements,
        message: `altered table public.${name}: added ${missing.length} missing column(s)`,
      });
      continue;
    }
    const statements = [buildTableDDL(table, cfg)];
    const grant = buildTableGrantDDL(name, cfg.role);
    if (grant) statements.push(grant);
    tasks.push({
      table,
      name,
      kind: 'create',
      statements,
      message: `created table public.${name} (${table.columns.length} columns, modo ${table.modo})`,
    });
  }

  // Phase 2 (parallel): create/alter each table in its own transaction.
  const concurrency = run.failFast ? 1 : run.concurrency;
  const { ok, failed } = await withConcurrency(
    tasks,
    async (task) => {
      await run.applyObjectParallel('table', task.name, task.statements, { message: task.message });
      return task.name;
    },
    concurrency,
  );

  run.planned += ok.length;
  for (const { item, error } of failed) {
    await run.recordFailure('table', item.name, error);
  }
}

async function stageSequences(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg, resolver } = ctx;
  const rows = await fetchSequences(meta);
  for (const row of rows) {
    const name = sequenceRowName(row, cfg);
    try {
      if (await sequenceExists(client, 'public', name)) {
        await run.skip('sequence', name, 'already exists');
        continue;
      }
      const increment = row.increment_ ?? 1;
      let start = row.startvalue ?? 1;
      const rotina = (row.rotina ?? '').trim();
      let note = '';
      if (rotina) {
        const rmodo = resolver.routines.get(rotina.toUpperCase());
        const fn = physicalRoutineName(rotina, rmodo ?? 0, cfg);
        if (!run.dryRun) {
          if (rmodo === undefined) throw new Error(`routine ${rotina} was not found in ss036`);
          if (!(await functionExists(client, 'public', fn))) {
            throw new Error(`start routine public.${fn}() does not exist`);
          }
          const res = await run.tryQuery(() =>
            client.query<{ value: unknown }>(`select public.${qi(fn)}() as value`),
          );
          const value = res.rows[0]?.value;
          if (value === null || value === undefined) {
            throw new Error(`start routine public.${fn}() returned no value`);
          }
          start = Number(value);
          if (!Number.isFinite(start)) {
            throw new Error(`start routine public.${fn}() returned a non-numeric value: ${String(value)}`);
          }
        }
        note = ` (start from public.${fn}())`;
      }
      await run.applyObject('sequence', name, [buildSequenceDDL(name, increment, start)], {
        message: `created sequence public.${name}${note}`,
      });
    } catch (err) {
      await run.recordFailure('sequence', name, err);
    }
  }
}

async function stageOperators(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg, resolver } = ctx;
  const rows = await fetchOperators(meta);
  for (const op of rows) {
    const objName = `${op.name.trim()}(${op.larg}, ${op.rarg})`;
    try {
      if (await operatorExists(client, 'public', op.name.trim(), op.larg, op.rarg)) {
        await run.skip('operator', objName, 'already exists');
        continue;
      }
      const rmodo = resolver.routines.get(op.rotina.toUpperCase());
      const fn = physicalRoutineName(op.rotina, rmodo ?? 0, cfg);
      const statements: string[] = [];
      let note = '';
      if (!(await functionExists(client, 'public', fn))) {
        // The operator needs its implementation function; Delphi expects it to
        // exist from LoadProcedures, but in a fresh database it may not exist yet.
        const routine = await fetchRoutineByName(meta, op.rotina);
        if (!routine) throw new Error(`implementation routine ${op.rotina} was not found in ss036`);
        if (!routine.stmt || !routine.stmt.trim()) {
          throw new Error(`implementation routine ${op.rotina} has no stmt in ss036`);
        }
        statements.push(transpile(routine.stmt, resolver, cfg).trim());
        note = ` (with helper function public.${fn}())`;
      }
      statements.push(buildOperatorDDL(op, fn));
      await run.applyObject('operator', objName, statements, {
        message: `created operator ${objName}${note}`,
      });
    } catch (err) {
      await run.recordFailure('operator', objName, err);
    }
  }
}

async function stageRoutines(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg, resolver } = ctx;
  const rows = await fetchRoutines(meta);
  const concurrency = run.failFast ? 1 : run.concurrency;

  // Phase 1 (sequential): existence checks + transpilation on the stage client.
  const tasks: Array<{
    row: RoutineRow;
    fn: string;
    objectType: string;
    sql: string;
  }> = [];
  for (const row of rows) {
    const fn = physicalRoutineName(row.rotina, row.modo, cfg);
    const objectType = row.tipo === 3 ? 'view' : row.tipo === 6 ? 'aggregate' : 'routine';
    const exists =
      row.tipo === 3
        ? await viewOrMatviewExists(client, 'public', fn)
        : await functionExists(client, 'public', fn);
    if (exists) {
      await run.skip(objectType, fn, 'already exists');
      continue;
    }
    const sql = transpile(row.stmt, resolver, cfg).trim();
    if (!sql) throw new Error('stmt is empty');
    const leftover = findLeftoverMarkers(sql);
    if (leftover.length > 0) {
      await run.logger.warn(run.stage, `routine ${fn} kept unresolved markers: ${leftover.join(', ')}`, {
        objectType,
        objectName: fn,
      });
    }
    tasks.push({ row, fn, objectType, sql });
  }

  // Phase 2 (parallel): create each routine in its own transaction.
  const { ok, failed } = await withConcurrency(
    tasks,
    async (task) => {
      await run.applyObjectParallel(task.objectType, task.fn, [task.sql]);
      return task.fn;
    },
    concurrency,
  );

  run.planned += ok.length;
  for (const { item, error } of failed) {
    await run.recordFailure(routineObjectType(item.row), item.fn, error);
  }
}

function routineObjectType(row: RoutineRow): string {
  return row.tipo === 3 ? 'view' : row.tipo === 6 ? 'aggregate' : 'routine';
}

async function stageIndexes(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg, resolver } = ctx;
  const rows = await fetchIndexes(meta);

  // Phase 1 (sequential): existence checks + transpilation on the stage client.
  const tasks: Array<{
    index: IndexRow;
    name: string;
    sql: string;
  }> = [];
  for (const index of rows) {
    const name = buildIndexName(index, cfg);
    if (await indexExists(client, 'public', name)) {
      await run.skip('index', name, 'already exists');
      continue;
    }
    // Delphi transpiles every dictionary SQL fragment: index WHERE clauses
    // may carry the same tenant markers ([(alias)], ####, ???).
    let whereSource = (index.where_clause ?? '').trim();
    let transpiledWhere: string | undefined;
    if (whereSource !== '') {
      transpiledWhere = transpile(whereSource, resolver, cfg).trim();
      const leftover = findLeftoverMarkers(transpiledWhere);
      if (leftover.length > 0) {
        throw new Error(
          `unresolved transpiler markers (${leftover.join(', ')}) in index where clause`,
        );
      }
    }
    const sql = buildIndexDDL(index, cfg, transpiledWhere);
    tasks.push({ index, name, sql });
  }

  // Phase 2 (parallel): create each index in its own transaction.
  const concurrency = run.failFast ? 1 : run.concurrency;
  const { ok, failed } = await withConcurrency(
    tasks,
    async (task) => {
      await run.applyObjectParallel('index', task.name, [task.sql]);
      return task.name;
    },
    concurrency,
  );

  run.planned += ok.length;
  for (const { item, error } of failed) {
    await run.recordFailure('index', item.name, error);
  }
}

async function stageConstraints(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg, resolver } = ctx;
  const rows = await fetchConstraints(meta);

  // Phase 1 (sequential): existence checks + transpilation on the stage client.
  const tasks: Array<{
    con: ConstraintRow;
    tableName: string;
    conName: string;
    objName: string;
    sql: string;
  }> = [];
  for (const con of rows) {
    const tableName = buildConstraintTableName(con, cfg);
    const conName = buildConstraintName(con, cfg);
    const objName = `${tableName}.${conName}`;
    if (await constraintExists(client, 'public', tableName, conName)) {
      await run.skip('constraint', objName, 'already exists');
      continue;
    }
    if (con.tipo === 2 && !run.dryRun) {
      const fkTable = buildFkTableName(con, cfg);
      if (!(await tableExists(client, 'public', fkTable))) {
        await run.warnSkip(
          'constraint',
          objName,
          `foreign key references table public.${fkTable} which is outside the applied scope`,
        );
        continue;
      }
    }
    let checkSql: string | undefined;
    if (con.tipo === 3) {
      if (!con.check_stmt || !con.check_stmt.trim()) {
        throw new Error('check_stmt is empty');
      }
      checkSql = transpile(con.check_stmt, resolver, cfg).trim();
      const leftover = findLeftoverMarkers(checkSql);
      if (leftover.length > 0) {
        throw new Error(`unresolved transpiler markers (${leftover.join(', ')}) in check_stmt`);
      }
    }
    const sql = buildConstraintDDL(con, cfg, checkSql);
    tasks.push({ con, tableName, conName, objName, sql });
  }

  // Phase 2 (parallel): create each constraint in its own transaction.
  const concurrency = run.failFast ? 1 : run.concurrency;
  const { ok, failed } = await withConcurrency(
    tasks,
    async (task) => {
      await run.applyObjectParallel('constraint', task.objName, [task.sql]);
      return task.objName;
    },
    concurrency,
  );

  run.planned += ok.length;
  for (const { item, error } of failed) {
    await run.recordFailure('constraint', item.objName, error);
  }
}

async function stageRules(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg, resolver } = ctx;
  const rows = await fetchRules(meta);

  // Phase 1 (sequential): existence checks + transpilation on the stage client.
  const tasks: Array<{
    rule: RuleRow;
    objName: string;
    sql: string;
  }> = [];
  for (const rule of rows) {
    const name = buildRuleName(rule, cfg);
    const tableName = physicalTableName(rule.codtable, rule.modo, cfg);
    const objName = `${tableName}.${name}`;
    if (await ruleExists(client, 'public', tableName, name)) {
      await run.skip('rule', objName, 'already exists');
      continue;
    }
    let stmt: string | undefined;
    if (rule.action < 2 && (rule.stmt ?? '').trim() !== '') {
      stmt = transpile(rule.stmt as string, resolver, cfg).trim();
      const leftover = findLeftoverMarkers(stmt);
      if (leftover.length > 0) {
        throw new Error(`unresolved transpiler markers (${leftover.join(', ')}) in rule stmt`);
      }
    }
    const sql = buildRuleDDL(rule, cfg, stmt);
    tasks.push({ rule, objName, sql });
  }

  // Phase 2 (parallel): create each rule in its own transaction.
  const concurrency = run.failFast ? 1 : run.concurrency;
  const { ok, failed } = await withConcurrency(
    tasks,
    async (task) => {
      await run.applyObjectParallel('rule', task.objName, [task.sql]);
      return task.objName;
    },
    concurrency,
  );

  run.planned += ok.length;
  for (const { item, error } of failed) {
    await run.recordFailure('rule', item.objName, error);
  }
}

async function stageTriggers(run: StageRun, ctx: StageContext): Promise<void> {
  const { client, meta, cfg, resolver } = ctx;
  const defs = await fetchTriggerDefinitions(meta);
  const concurrency = run.failFast ? 1 : run.concurrency;

  // Part A - trigger functions defined in ss036 (tipo = 2) for target tables.
  // Phase 1 (sequential): existence checks + transpilation on the stage client.
  const fnTasks: Array<{
    def: TriggerDefinitionRow;
    fn: string;
    table: string;
    sql: string;
  }> = [];
  for (const def of defs) {
    const fn = buildTriggerFunctionName(def, cfg);
    const table = buildTriggerTableName(def, cfg);
    if (await functionExists(client, 'public', fn)) {
      await run.skip('trigger-function', fn, 'already exists');
      continue;
    }
    if (!def.stmt || !def.stmt.trim()) {
      throw new Error(`ss036 has no stmt for trigger routine ${def.rotina}`);
    }
    const sql = transpile(def.stmt, resolver, cfg).trim();
    const leftover = findLeftoverMarkers(sql);
    if (leftover.length > 0) {
      throw new Error(`unresolved transpiler markers (${leftover.join(', ')}) in trigger stmt`);
    }
    fnTasks.push({ def, fn, table, sql });
  }

  // Phase 2 (parallel): create each trigger function in its own transaction.
  const { ok: fnOk, failed: fnFailed } = await withConcurrency(
    fnTasks,
    async (task) => {
      await run.applyObjectParallel(
        'trigger-function',
        task.fn,
        [task.sql],
        {
          message: `created trigger function public.${task.fn}() for table public.${task.table}`,
          verify: async () => {
            if (run.dryRun) return null;
            // Re-check existence on the stage client (may have been created by a sibling task).
            return (await functionExists(client, 'public', task.fn))
              ? null
              : `function public.${task.fn}() was not created by the ss036 statement`;
          },
        },
      );
      return task.fn;
    },
    concurrency,
  );
  run.planned += fnOk.length;
  for (const { item, error } of fnFailed) {
    await run.recordFailure('trigger-function', item.fn, error);
  }

  // Part B - trigger attachments (Delphi LoadTriggers).
  // Phase 1 (sequential): existence checks on the stage client.
  const seen = new Set<string>();
  const triggerTasks: Array<{
    def: TriggerDefinitionRow;
    fn: string;
    table: string;
    objName: string;
    sql: string;
  }> = [];
  for (const def of defs) {
    const fn = buildTriggerFunctionName(def, cfg);
    const table = buildTriggerTableName(def, cfg);
    const objName = `${table}.${fn}`;
    if (seen.has(objName)) {
      await run.skip('trigger', objName, 'duplicate definition for the same table/routine');
      continue;
    }
    seen.add(objName);
    if (await triggerExists(client, 'public', table, fn)) {
      await run.skip('trigger', objName, 'already exists');
      continue;
    }
    if (!run.dryRun && !(await tableExists(client, 'public', table))) {
      throw new Error(`table public.${table} does not exist`);
    }
    if (!run.dryRun && !(await functionExists(client, 'public', fn))) {
      throw new Error(`trigger function public.${fn}() does not exist`);
    }
    const sql = buildTriggerDDL(def, cfg);
    triggerTasks.push({ def, fn, table, objName, sql });
  }

  // Phase 2 (parallel): create each trigger attachment in its own transaction.
  const { ok: trgOk, failed: trgFailed } = await withConcurrency(
    triggerTasks,
    async (task) => {
      await run.applyObjectParallel('trigger', task.objName, [task.sql], {
        message: `created trigger ${task.fn} on public.${task.table}`,
      });
      return task.objName;
    },
    concurrency,
  );
  run.planned += trgOk.length;
  for (const { item, error } of trgFailed) {
    await run.recordFailure('trigger', item.objName, error);
  }
}

const STAGE_FUNCS: Record<StageName, (run: StageRun, ctx: StageContext) => Promise<void>> = {
  prereqs: stagePrereqs,
  types: async (run, ctx) => stageTypes(run, ctx),
  domains: async (run, ctx) => stageDomains(run, ctx),
  tables: async (run, ctx) => stageTables(run, ctx),
  sequences: async (run, ctx) => stageSequences(run, ctx),
  operators: async (run, ctx) => stageOperators(run, ctx),
  routines: async (run, ctx) => stageRoutines(run, ctx),
  indexes: async (run, ctx) => stageIndexes(run, ctx),
  constraints: async (run, ctx) => stageConstraints(run, ctx),
  rules: async (run, ctx) => stageRules(run, ctx),
  triggers: async (run, ctx) => stageTriggers(run, ctx),
};

/**
 * Applies the physical objects defined by the exported dictionary in Delphi
 * engine order. Stages run sequentially (dependencies between stages). Within
 * a stage, Phase 1 runs existence checks + transpilation sequentially on the
 * stage client, and Phase 2 creates each object in its own transaction
 * (separate pool client) so objects are created concurrently. Failures are
 * captured per object and do not abort the remaining objects of the stage.
 */
export async function applyObjects(
  destPool: PgPool,
  cfg: AppConfig,
  logger: RunLogger,
  opts: ApplyOptions,
): Promise<ApplySummary> {
  const applyRoutines = opts.withRoutines ?? cfg.applyRoutines;
  const selected = STAGE_ORDER.filter((s) => !opts.stages || opts.stages.includes(s));
  const client = await destPool.connect();
  const summaries: StageSummary[] = [];
  let metaClient: PgClient = client;
  let ownedMetaClient: PgClient | null = null;

  try {
    let resolver: DictionaryResolver;
    try {
      resolver = await loadResolver(client);
    } catch (err) {
      if (!opts.dryRun || !opts.fallbackMetadataPool) throw err;
      ownedMetaClient = await opts.fallbackMetadataPool.connect();
      try {
        resolver = await loadResolver(ownedMetaClient);
        metaClient = ownedMetaClient;
      } catch {
        ownedMetaClient.release();
        ownedMetaClient = null;
        throw err;
      }
      await logger.info(
        'apply',
        'destination has no dictionary tables yet; dry-run is reading dictionary metadata from the source database',
      );
    }

    let stageIndex = 0;
    for (const stage of selected) {
      stageIndex += 1;
      if (stage === 'routines' && !applyRoutines) {
        logger.stage('routines');
        await logger.info(
          'routines',
          `[${stageIndex}/${selected.length}] stage skipped (disabled; use --with-routines or APPLY_ROUTINES=true to run Delphi LoadProcedures)`,
        );
        continue;
      }
      logger.stage(stage);
      await logger.info(
        stage,
        `[${stageIndex}/${selected.length}] stage started${opts.dryRun ? ' (dry-run)' : ''}`,
      );
      const run = new StageRun(
        client,
        logger,
        stage,
        opts.dryRun,
        opts.failFast ?? false,
        destPool,
        opts.concurrency ?? 4,
      );
      const started = Date.now();
      let aborted = false;
      let stageFatal = false;
      try {
        await run.begin();
        await STAGE_FUNCS[stage](run, { cfg, resolver, client, meta: metaClient });
        await run.commit();
      } catch (err) {
        await run.rollback();
        if (err instanceof StageAbort) {
          aborted = true;
        } else {
          stageFatal = true;
          await run.recordFailure('stage', stage, err);
        }
      }
      const durationMs = Date.now() - started;
      const summary: StageSummary = {
        stage,
        durationMs,
        planned: run.planned,
        created: run.created,
        skipped: run.skipped,
        failed: run.failed,
        warnings: run.warnings,
        errors: run.errors,
        warningsList: run.warningsList,
        ...(aborted ? { aborted: true } : {}),
      };
      summaries.push(summary);
      await logger.info(
        stage,
        `${opts.dryRun ? 'planned' : 'created'}=${run.created + run.planned} skipped=${run.skipped} ` +
          `failed=${run.failed} warnings=${run.warnings} (${formatDuration(durationMs)})`,
      );
      if (stageFatal || aborted) {
        await logger.error(stage, `stage ${stage} stopped${stageFatal ? ' on a fatal error' : ' (--fail-fast)'}; remaining stages were not executed`);
        break;
      }
    }
  } finally {
    if (ownedMetaClient) ownedMetaClient.release();
    client.release();
  }

  const totals = summaries.reduce(
    (acc, s) => {
      acc.planned += s.planned;
      acc.created += s.created;
      acc.skipped += s.skipped;
      acc.failed += s.failed;
      acc.warnings += s.warnings;
      return acc;
    },
    { planned: 0, created: 0, skipped: 0, failed: 0, warnings: 0 },
  );

  logger.stage('apply');
  await logger.info(
    'apply',
    `apply finished: created=${totals.created} planned=${totals.planned} skipped=${totals.skipped} ` +
      `failed=${totals.failed} warnings=${totals.warnings}`,
  );

  return { dryRun: opts.dryRun, withRoutines: applyRoutines, stages: summaries, totals };
}

export type { TriggerDefinitionRow };
