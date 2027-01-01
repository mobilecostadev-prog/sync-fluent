import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

/** Project root (works both from `src/` through tsx and from `dist/`). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load the project `.env` first; also accept a `.env` in the current directory
// when the CLI is invoked from elsewhere. Existing variables are never overridden.
dotenv.config({ path: path.join(PACKAGE_ROOT, '.env'), quiet: true });
if (path.resolve(process.cwd()) !== PACKAGE_ROOT) {
  dotenv.config({ path: path.resolve(process.cwd(), '.env'), override: false, quiet: true });
}

/**
 * Dictionary tables exported by default.
 *
 * The first 15 are the ones that originate the physical objects (analysis
 * §10.3/§10.7). The last 5 (ss018, ss034, ss035, ss056, ss057) are system
 * tables referenced by foreign keys of those dictionary tables (ss009 ->
 * ss018/ss057, ss012 -> ss018/ss034/ss056, ss013 -> ss018, ss023 -> ss018/
 * ss034/ss056, ss032 -> ss018, ss036 -> ss018/ss035); exporting them keeps the
 * FK closure of the dictionary self-contained when the constraints are applied.
 */
export const DEFAULT_DICTIONARY_TABLES = [
  'ss068',
  'ss086',
  'ss085',
  'ss036',
  'ss009',
  'ss023',
  'ss119',
  'ss120',
  'ss012',
  'ss013',
  'ss121',
  'ss032',
  'ss062',
  'ss006',
  'ss128',
  'ss018',
  'ss034',
  'ss035',
  'ss056',
  'ss057',
] as const;

export const STAGE_ORDER = [
  'prereqs',
  'types',
  'domains',
  'tables',
  'sequences',
  'operators',
  'routines',
  'indexes',
  'constraints',
  'rules',
  'triggers',
] as const;

export type StageName = (typeof STAGE_ORDER)[number];

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppConfig {
  sourceUrl: string;
  destUrl: string;
  company: string;
  branch: string;
  role: string;
  tablespaceTables: string;
  tablespaceIndex: string;
  tablespaceUnique: string;
  dictionaryTables: string[];
  applyRoutines: boolean;
  supabaseUrl?: string;
  supabaseKey?: string;
  sqliteUrl: string;
  logLevel: LogLevel;
  /** When set, every processing event is also written to a log file under this directory. */
  logDir?: string;
  pgConnectTimeoutMs: number;
  pgStatementTimeoutMs: number;
}

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const boolish = z
  .string()
  .optional()
  .transform((v) => ['1', 'true', 'yes', 'on'].includes((v ?? '').trim().toLowerCase()));

const intish = (fallback: number) =>
  z
    .string()
    .optional()
    .transform((v) => {
      const n = Number.parseInt((v ?? '').trim(), 10);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    });

const rawSchema = z.object({
  SOURCE_DATABASE_URL: optionalString,
  SUPABASE_SOURCE_URL: optionalString,
  DEST_DATABASE_URL: optionalString,
  SUPABASE_DEST_URL: optionalString,
  TARGET_DATABASE_URL: optionalString,
  APP_COMPANY: z.string().optional().default('0000'),
  APP_BRANCH: z.string().optional().default('001'),
  APP_ROLE: z.string().optional().default(''),
  APP_TABLESPACE_TABLES: z.string().optional().default(''),
  APP_TABLESPACE_INDEX: z.string().optional().default(''),
  APP_TABLESPACE_UNIQUE: z.string().optional().default(''),
  DICTIONARY_TABLES: optionalString,
  APPLY_ROUTINES: boolish,
  SUPABASE_URL: optionalString,
  SUPABASE_SERVICE_ROLE_KEY: optionalString,
  SUPABASE_ANON_KEY: optionalString,
  SYNC_FLUENT_SQLITE_URL: z.string().optional().default('file:../data/sync-fluent.db'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional().default('info'),
  SYNC_FLUENT_LOG_DIR: optionalString,
  PG_CONNECT_TIMEOUT_MS: intish(20000),
  PG_STATEMENT_TIMEOUT_MS: intish(180000),
});

function assertPostgresUrl(name: string, value: string | undefined): string {
  if (!value) {
    throw new Error(
      `Missing ${name}. Set SOURCE_DATABASE_URL and DEST_DATABASE_URL in .env (legacy aliases SUPABASE_SOURCE_URL / SUPABASE_DEST_URL are also accepted).`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`${name} must use the postgresql:// scheme.`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const raw = rawSchema.parse(env);
  const sourceUrl = assertPostgresUrl(
    'SOURCE_DATABASE_URL',
    raw.SOURCE_DATABASE_URL ?? raw.SUPABASE_SOURCE_URL,
  );
  const destUrl = assertPostgresUrl(
    'DEST_DATABASE_URL',
    raw.DEST_DATABASE_URL ?? raw.TARGET_DATABASE_URL ?? raw.SUPABASE_DEST_URL,
  );

  const company = raw.APP_COMPANY.trim();
  if (!/^[A-Za-z0-9]{1,4}$/.test(company)) {
    throw new Error('APP_COMPANY must be 1 to 4 alphanumeric characters (Fluent company code, e.g. 0000).');
  }
  const branch = raw.APP_BRANCH.trim();
  if (!/^\d{3}$/.test(branch)) {
    throw new Error('APP_BRANCH must be exactly 3 digits (masked branch, e.g. 001).');
  }

  const dictionaryTables = Array.from(
    new Set(
      raw.DICTIONARY_TABLES
        ? raw.DICTIONARY_TABLES.split(',').map((t) => t.trim().toLowerCase())
        : [...DEFAULT_DICTIONARY_TABLES],
    ),
  ).filter(Boolean);

  if (dictionaryTables.some((t) => !/^[a-z][a-z0-9_]*$/.test(t))) {
    throw new Error('DICTIONARY_TABLES contains an invalid table name.');
  }

  const role = raw.APP_ROLE.trim();
  const tablespaceTables = raw.APP_TABLESPACE_TABLES.trim();
  const tablespaceIndex = raw.APP_TABLESPACE_INDEX.trim();
  const tablespaceUnique = raw.APP_TABLESPACE_UNIQUE.trim();
  const identRe = /^[A-Za-z_][A-Za-z0-9_$]*$/;
  for (const [name, value] of [
    ['APP_ROLE', role],
    ['APP_TABLESPACE_TABLES', tablespaceTables],
    ['APP_TABLESPACE_INDEX', tablespaceIndex],
    ['APP_TABLESPACE_UNIQUE', tablespaceUnique],
  ] as const) {
    if (value && !identRe.test(value)) {
      throw new Error(`${name} must be a single valid SQL identifier (letters, digits, _ or $).`);
    }
  }

  return {
    sourceUrl,
    destUrl,
    company,
    branch,
    role,
    tablespaceTables,
    tablespaceIndex,
    tablespaceUnique,
    dictionaryTables,
    applyRoutines: raw.APPLY_ROUTINES,
    supabaseUrl: raw.SUPABASE_URL,
    supabaseKey: raw.SUPABASE_SERVICE_ROLE_KEY ?? raw.SUPABASE_ANON_KEY,
    sqliteUrl: raw.SYNC_FLUENT_SQLITE_URL,
    logLevel: raw.LOG_LEVEL,
    logDir: raw.SYNC_FLUENT_LOG_DIR,
    pgConnectTimeoutMs: raw.PG_CONNECT_TIMEOUT_MS,
    pgStatementTimeoutMs: raw.PG_STATEMENT_TIMEOUT_MS,
  };
}

/** Masks the password of a PostgreSQL URL before logging. */
export function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '<invalid-url>';
  }
}

export function describeTenant(cfg: Pick<AppConfig, 'company' | 'branch'>): string {
  return `company=${cfg.company} (shared suffix ${cfg.company}000), branch=${cfg.company}${cfg.branch}`;
}
