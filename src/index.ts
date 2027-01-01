#!/usr/bin/env node
import { Command } from 'commander';
import { loadConfig, maskUrl, STAGE_ORDER, type AppConfig, type StageName } from './config.js';
import { createPool, type PgPool } from './db/connections.js';
import { prisma } from './prisma.js';
import { startRun, finishRun } from './logger.js';
import { exportDictionary } from './engine/dictionary.js';
import { applyObjects, errorMessage, type ApplyOptions, type ApplySummary } from './engine/apply.js';
import { runCheck } from './commands/check.js';
import { runStatus } from './commands/status.js';

interface Pools {
  cfg: AppConfig;
  sourcePool: PgPool;
  destPool: PgPool;
}

async function withPools<T>(fn: (p: Pools) => Promise<T>): Promise<T> {
  const cfg = loadConfig();
  const sourcePool = createPool(cfg.sourceUrl, 'source', cfg);
  const destPool = createPool(cfg.destUrl, 'destination', cfg);
  try {
    return await fn({ cfg, sourcePool, destPool });
  } finally {
    await Promise.allSettled([sourcePool.end(), destPool.end()]);
  }
}

function parseTableList(raw: string | undefined, cfg: AppConfig): string[] {
  if (!raw) return cfg.dictionaryTables;
  const tables = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tables.length === 0) throw new Error('--tables must list at least one dictionary table.');
  const invalid = tables.filter((t) => !/^[a-z][a-z0-9_]*$/.test(t));
  if (invalid.length > 0) throw new Error(`Invalid --tables value(s): ${invalid.join(', ')}`);
  return [...new Set(tables)];
}

function parseStageList(raw: string | undefined): StageName[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const invalid = parts.filter((p) => !(STAGE_ORDER as readonly string[]).includes(p));
  if (invalid.length > 0) {
    throw new Error(`Invalid --stages value(s): ${invalid.join(', ')}. Valid stages: ${STAGE_ORDER.join(', ')}`);
  }
  // Always execute in engine order (dependencies); user selection only filters.
  return STAGE_ORDER.filter((s) => parts.includes(s));
}

async function cmdCheck(): Promise<void> {
  await withPools(async ({ cfg, sourcePool, destPool }) => {
    const { runId, logger } = await startRun(
      prisma,
      'check',
      { source: maskUrl(cfg.sourceUrl), destination: maskUrl(cfg.destUrl) },
      false,
      cfg.logLevel,
      cfg.logDir,
    );
    try {
      const result = await runCheck(cfg, sourcePool, destPool, logger);
      await finishRun(prisma, runId, 'success', result);
    } catch (err) {
      const message = errorMessage(err);
      await logger.error('check', message, { error: message });
      await finishRun(prisma, runId, 'failed', {}, message);
      process.exitCode = 1;
    } finally {
      logger.close();
    }
  });
}

async function cmdDictionaryExport(opts: { tables?: string; replace?: boolean; dryRun?: boolean }): Promise<void> {
  await withPools(async ({ cfg, sourcePool, destPool }) => {
    const tables = parseTableList(opts.tables, cfg);
    const dryRun = Boolean(opts.dryRun);
    const replace = Boolean(opts.replace);
    const params = {
      source: maskUrl(cfg.sourceUrl),
      destination: maskUrl(cfg.destUrl),
      tables,
      replace,
      dryRun,
    };
    const { runId, logger } = await startRun(
      prisma,
      'dictionary:export',
      params,
      dryRun,
      cfg.logLevel,
      cfg.logDir,
    );
    try {
      const results = await exportDictionary(sourcePool, destPool, logger, { tables, replace, dryRun });
      const failed = results.filter((r) => r.status === 'failed').length;
      const status = failed > 0 ? 'failed' : dryRun ? 'dry_run' : 'success';
      await finishRun(prisma, runId, status, { results }, failed > 0 ? `${failed} table(s) failed` : undefined);
      if (failed > 0) process.exitCode = 1;
    } catch (err) {
      const message = errorMessage(err);
      await logger.error('dictionary:export', message, { error: message });
      await finishRun(prisma, runId, 'failed', {}, message);
      process.exitCode = 1;
    } finally {
      logger.close();
    }
  });
}

async function cmdObjectsApply(opts: {
  dryRun?: boolean;
  stages?: string;
  withRoutines?: boolean;
  failFast?: boolean;
  concurrency?: number;
}): Promise<void> {
  await withPools(async ({ cfg, sourcePool, destPool }) => {
    const dryRun = Boolean(opts.dryRun);
    const stages = parseStageList(opts.stages);
    const applyOpts: ApplyOptions = {
      dryRun,
      stages,
      withRoutines: opts.withRoutines,
      failFast: Boolean(opts.failFast),
      concurrency: opts.concurrency,
    };
    const params = {
      destination: maskUrl(cfg.destUrl),
      company: cfg.company,
      branch: cfg.branch,
      role: cfg.role || null,
      dryRun,
      stages: stages ?? STAGE_ORDER,
      withRoutines: opts.withRoutines ?? cfg.applyRoutines,
      failFast: Boolean(opts.failFast),
    };
    const { runId, logger } = await startRun(
      prisma,
      'objects:apply',
      params,
      dryRun,
      cfg.logLevel,
      cfg.logDir,
    );
    try {
      const summary = await applyObjects(destPool, cfg, logger, {
        ...applyOpts,
        fallbackMetadataPool: sourcePool,
      });
      const status = summary.totals.failed > 0 ? 'failed' : dryRun ? 'dry_run' : 'success';
      await finishRun(
        prisma,
        runId,
        status,
        summary,
        summary.totals.failed > 0 ? `${summary.totals.failed} object(s) failed` : undefined,
      );
      if (summary.totals.failed > 0) process.exitCode = 1;
    } catch (err) {
      const message = errorMessage(err);
      await logger.error('objects:apply', message, { error: message });
      await finishRun(prisma, runId, 'failed', {}, message);
      process.exitCode = 1;
    } finally {
      logger.close();
    }
  });
}

async function cmdRun(opts: {
  tables?: string;
  replace?: boolean;
  dryRun?: boolean;
  stages?: string;
  withRoutines?: boolean;
  failFast?: boolean;
  concurrency?: number;
}): Promise<void> {
  await withPools(async ({ cfg, sourcePool, destPool }) => {
    const tables = parseTableList(opts.tables, cfg);
    const dryRun = Boolean(opts.dryRun);
    const replace = Boolean(opts.replace);
    const stages = parseStageList(opts.stages);
    const params = {
      source: maskUrl(cfg.sourceUrl),
      destination: maskUrl(cfg.destUrl),
      tables,
      replace,
      dryRun,
      company: cfg.company,
      branch: cfg.branch,
      role: cfg.role || null,
      stages: stages ?? STAGE_ORDER,
      withRoutines: opts.withRoutines ?? cfg.applyRoutines,
      failFast: Boolean(opts.failFast),
    };
    const { runId, logger } = await startRun(
      prisma,
      'run',
      params,
      dryRun,
      cfg.logLevel,
      cfg.logDir,
    );
    const summary: {
      export?: Awaited<ReturnType<typeof exportDictionary>>;
      exportFailed?: number;
      apply?: ApplySummary | null;
    } = {};
    try {
      summary.export = await exportDictionary(sourcePool, destPool, logger, { tables, replace, dryRun });
      summary.exportFailed = summary.export.filter((r) => r.status === 'failed').length;

      if (summary.exportFailed > 0) {
        const message = `dictionary export had ${summary.exportFailed} failed table(s); objects:apply was not started`;
        await logger.error('run', message, { error: message });
        await finishRun(prisma, runId, 'failed', summary, message);
        process.exitCode = 1;
        return;
      }

      logger.stage('apply');
      summary.apply = await applyObjects(destPool, cfg, logger, {
        dryRun,
        stages,
        withRoutines: opts.withRoutines,
        failFast: Boolean(opts.failFast),
        concurrency: opts.concurrency,
        fallbackMetadataPool: sourcePool,
      });
      const failed = summary.apply.totals.failed;
      const status = failed > 0 ? 'failed' : dryRun ? 'dry_run' : 'success';
      await finishRun(
        prisma,
        runId,
        status,
        summary,
        failed > 0 ? `${failed} object(s) failed` : undefined,
      );
      if (failed > 0) process.exitCode = 1;
    } catch (err) {
      const message = errorMessage(err);
      await logger.error('run', message, { error: message });
      await finishRun(prisma, runId, 'failed', summary, message);
      process.exitCode = 1;
    } finally {
      logger.close();
    }
  });
}

const program = new Command();
program
  .name('sync-fluent')
  .description(
    'Export the Fluent dictionary (ss* tables) and create the physical objects for ss009.table_sys=1, status=0, view=0',
  )
  .version('1.0.0');

program
  .command('check')
  .description('Check source/destination connectivity, dictionary counts and target scope')
  .action(async () => {
    await cmdCheck();
  });

program
  .command('dictionary:export')
  .description('Export the Fluent dictionary tables from source to destination')
  .option('--tables <list>', 'comma-separated dictionary tables (default: DICTIONARY_TABLES / built-in list)')
  .option('--replace', 'replace the entire destination table content instead of upserting by primary key')
  .option('--dry-run', 'do not write anything; only log the planned export')
  .action(async (opts) => {
    await cmdDictionaryExport(opts);
  });

program
  .command('objects:apply')
  .description('Create physical objects defined by the exported dictionary (Delphi engine order)')
  .option('--dry-run', 'do not execute DDL; only log the planned statements')
  .option('--stages <list>', `comma-separated stages (${STAGE_ORDER.join(', ')})`)
  .option('--with-routines', 'also run ss036 global routines (Delphi LoadProcedures: tipo 1, 3, 6 + tipo 2)')
  .option('--fail-fast', 'stop at the first failed object (rolls back the current stage)')
  .option(
    '--concurrency <n>',
    'max objects applied in parallel per stage (default 4; forced to 1 with --fail-fast)',
    (v) => Number.parseInt(v, 10),
  )
  .action(async (opts) => {
    await cmdObjectsApply(opts);
  });

program
  .command('run')
  .description('Run dictionary:export followed by objects:apply in a single recorded run')
  .option('--tables <list>', 'comma-separated dictionary tables to export first')
  .option('--replace', 'replace destination dictionary table content instead of upserting')
  .option('--dry-run', 'do not write anything; only log planned export and DDL')
  .option('--stages <list>', `comma-separated apply stages (${STAGE_ORDER.join(', ')})`)
  .option('--with-routines', 'also run ss036 global routines (Delphi LoadProcedures)')
  .option('--fail-fast', 'stop at the first failed object')
  .option(
    '--concurrency <n>',
    'max objects applied in parallel per stage (default 4; forced to 1 with --fail-fast)',
    (v) => Number.parseInt(v, 10),
  )
  .action(async (opts) => {
    await cmdRun(opts);
  });

program
  .command('status')
  .description('Show recorded runs and their events (local SQLite control-plane database)')
  .option('--run <id>', 'show run details and events for this run id')
  .option('--limit <n>', 'maximum rows to show (0 = all)', (v) => Number.parseInt(v, 10))
  .option('--errors', 'when used with --run, show only warn/error events')
  .option('--level <level>', 'when used with --run, filter by event level (debug|info|success|warn|error)')
  .option('--sql', 'when used with --run, print the SQL stored in events')
  .option('--json', 'print raw JSON')
  .action(async (opts) => {
    const limit = opts.limit !== undefined && Number.isFinite(opts.limit) ? opts.limit : undefined;
    await runStatus(prisma, {
      runId: opts.run !== undefined ? Number.parseInt(opts.run, 10) : undefined,
      limit,
      errors: Boolean(opts.errors),
      level: opts.level,
      sql: Boolean(opts.sql),
      json: Boolean(opts.json),
    });
  });

async function main(): Promise<void> {
  await program.parseAsync(process.argv);
}

main()
  .catch((err) => {
    process.stderr.write(`Error: ${errorMessage(err)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
