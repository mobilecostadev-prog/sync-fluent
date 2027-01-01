import type { AppConfig } from '../config.js';
import { maskUrl } from '../config.js';
import type { PgPool } from '../db/connections.js';
import { serverInfo, tableExists } from '../db/connections.js';
import { qi } from '../identifier.js';
import type { RunLogger } from '../logger.js';

export interface DictionaryCount {
  table: string;
  sourceRows: number | null;
  destinationRows: number | null;
}

export interface RestCheck {
  url: string;
  reachable: boolean;
  error: string | null;
  note: string;
}

export interface CheckResult {
  source: {
    url: string;
    database: string;
    user: string;
    serverVersion: string;
    addr: string | null;
    port: number | null;
  };
  destination: {
    url: string;
    database: string;
    user: string;
    serverVersion: string;
    addr: string | null;
    port: number | null;
  };
  dictionary: DictionaryCount[];
  scope: { modo: number; tables: number }[];
  scopeTotal: number | null;
  destinationObjects: { tables: number; views: number; indexes: number; functions: number } | null;
  supabaseRest: RestCheck | null;
}

async function countRows(pool: PgPool, table: string): Promise<number | null> {
  const client = await pool.connect();
  try {
    if (!(await tableExists(client, 'public', table))) return null;
    const res = await client.query<{ c: string }>(`select count(*)::text as c from public.${qi(table)}`);
    return Number(res.rows[0]?.c ?? 0);
  } finally {
    client.release();
  }
}

export async function runCheck(
  cfg: AppConfig,
  sourcePool: PgPool,
  destPool: PgPool,
  logger: RunLogger,
): Promise<CheckResult> {
  const stage = 'check';
  logger.stage(stage);

  const [sourceClient, destClient] = await Promise.all([
    sourcePool.connect().catch((err: unknown) => {
      throw new Error(
        `Could not connect to source ${maskUrl(cfg.sourceUrl)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }),
    destPool.connect().catch((err: unknown) => {
      throw new Error(
        `Could not connect to destination ${maskUrl(cfg.destUrl)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }),
  ]);

  let sourceInfo;
  let destInfo;
  let dictionary: DictionaryCount[] = [];
  let scope: { modo: number; tables: number }[] = [];
  let destinationObjects: CheckResult['destinationObjects'] = null;
  try {
    sourceInfo = await serverInfo(sourceClient);
    destInfo = await serverInfo(destClient);

    await logger.info(
      stage,
      `source: ${maskUrl(cfg.sourceUrl)} database=${sourceInfo.database} user=${sourceInfo.user} server=${sourceInfo.version.split(' (')[0]}`,
    );
    await logger.info(
      stage,
      `destination: ${maskUrl(cfg.destUrl)} database=${destInfo.database} user=${destInfo.user} server=${destInfo.version.split(' (')[0]}`,
    );

    // Destination public schema inventory.
    const objRes = await destClient.query<{
      tables: string;
      views: string;
      indexes: string;
      functions: string;
    }>(`
      select
        (select count(*)::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind in ('r', 'p')) as tables,
        (select count(*)::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind in ('v', 'm')) as views,
        (select count(*)::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind = 'i') as indexes,
        (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public') as functions
    `);
    const o = objRes.rows[0];
    destinationObjects = {
      tables: Number(o?.tables ?? 0),
      views: Number(o?.views ?? 0),
      indexes: Number(o?.indexes ?? 0),
      functions: Number(o?.functions ?? 0),
    };
    await logger.info(
      stage,
      `destination public objects: tables=${destinationObjects.tables} views=${destinationObjects.views} indexes=${destinationObjects.indexes} functions=${destinationObjects.functions}`,
    );

    // Scope of target tables in the source dictionary.
    const hasSs009 = await tableExists(sourceClient, 'public', 'ss009');
    if (hasSs009) {
      const scopeRes = await sourceClient.query<{ modo: number; tables: string }>(
        `select modo, count(*)::text as tables
           from public.ss009
          where table_sys = 1 and status = 0 and "view" = 0
          group by modo
          order by modo`,
      );
      scope = scopeRes.rows.map((r) => ({ modo: Number(r.modo), tables: Number(r.tables) }));
      await logger.info(
        stage,
        `target scope in source ss009 (table_sys=1, status=0, view=0): ${scope
          .map((s) => `modo${s.modo}=${s.tables}`)
          .join(', ')} (total ${scope.reduce((a, b) => a + b.tables, 0)})`,
      );
      await logger.info(
        stage,
        `tenant: company=${cfg.company} sharedSuffix=${cfg.company}000 branch=${cfg.company}${cfg.branch} role=${cfg.role || '<none>'}`,
      );
    } else {
      await logger.warn(stage, 'source public.ss009 was not found; cannot compute target scope');
    }
  } finally {
    sourceClient.release();
    destClient.release();
  }

  // Dictionary tables present in source and destination.
  for (const table of cfg.dictionaryTables) {
    const [sourceRows, destinationRows] = await Promise.all([
      countRows(sourcePool, table),
      countRows(destPool, table),
    ]);
    dictionary.push({ table, sourceRows, destinationRows });
    const status =
      sourceRows === null
        ? 'missing in source'
        : destinationRows === null
          ? 'missing in destination'
          : destinationRows === sourceRows
            ? 'in sync'
            : 'count differs';
    await logger.info(
      stage,
      `dictionary ${table}: source=${sourceRows ?? '-'} destination=${destinationRows ?? '-'} (${status})`,
      { objectType: 'dictionary-table', objectName: table },
    );
  }
  const missingDest = dictionary.filter((d) => d.sourceRows !== null && d.destinationRows === null).length;
  const missingSource = dictionary.filter((d) => d.sourceRows === null).length;
  await logger.info(
    stage,
    `dictionary tables checked: ${dictionary.length}, missing in source=${missingSource}, missing in destination=${missingDest}`,
  );

  // Optional Supabase REST health check.
  let supabaseRest: RestCheck | null = null;
  if (cfg.supabaseUrl && cfg.supabaseKey) {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const client = createClient(cfg.supabaseUrl, cfg.supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { error } = await client.from('mc_version').select('version', { count: 'exact', head: true });
      supabaseRest = {
        url: cfg.supabaseUrl,
        reachable: true,
        error: error?.message ?? null,
        note: error
          ? 'REST responded, but mc_version is not readable yet (expected before objects:apply)'
          : 'REST reachable and mc_version readable',
      };
      await logger.info(stage, `supabase REST: ${supabaseRest.note}`);
    } catch (err) {
      supabaseRest = {
        url: cfg.supabaseUrl,
        reachable: false,
        error: err instanceof Error ? err.message : String(err),
        note: 'REST request failed',
      };
      await logger.warn(stage, `supabase REST check failed: ${supabaseRest.error}`);
    }
  }

  return {
    source: {
      url: maskUrl(cfg.sourceUrl),
      database: sourceInfo.database,
      user: sourceInfo.user,
      serverVersion: sourceInfo.version,
      addr: sourceInfo.serverAddr,
      port: sourceInfo.serverPort,
    },
    destination: {
      url: maskUrl(cfg.destUrl),
      database: destInfo.database,
      user: destInfo.user,
      serverVersion: destInfo.version,
      addr: destInfo.serverAddr,
      port: destInfo.serverPort,
    },
    dictionary,
    scope,
    scopeTotal: scope.length ? scope.reduce((a, b) => a + b.tables, 0) : null,
    destinationObjects,
    supabaseRest,
  };
}
