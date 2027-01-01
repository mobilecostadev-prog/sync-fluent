import { describe, it, expect } from 'vitest';
import { applyObjects } from '../../src/engine/apply.ts';
import type { PgPool, PgClient } from '../../src/db/connections.js';
import type { AppConfig } from '../../src/config.js';
import type { DictionaryResolver } from '../../src/engine/transpiler.js';

const cfg: AppConfig = {
  sourceUrl: 'postgresql://localhost:5432/src',
  destUrl: 'postgresql://localhost:5432/dst',
  company: '0000',
  branch: '001',
  role: '',
  tablespaceTables: '',
  tablespaceIndex: '',
  tablespaceUnique: '',
  dictionaryTables: ['ss009'],
  applyRoutines: false,
  supabaseUrl: undefined,
  supabaseKey: undefined,
  sqliteUrl: 'file:../data/sync-fluent.db',
  logLevel: 'info',
  pgConnectTimeoutMs: 20000,
  pgStatementTimeoutMs: 180000,
};

const resolver: DictionaryResolver = {
  tables: new Map([['SS009', 0]]),
  routines: new Map(),
};

const ss009Columns = [
  {
    codtable: 'ss009',
    modo: 0,
    columnname: 'id',
    datatype: 'I',
    pg_datatype: 'integer',
    required_length: 0,
    required_precision: 0,
    size: null,
    precision: null,
    allownull: 0,
    array_: 0,
    default_: null,
    default_is_formula: 0,
    order_: 1,
  },
  {
    codtable: 'ss009',
    modo: 0,
    columnname: 'nome',
    datatype: 'V',
    pg_datatype: 'varchar',
    required_length: 1,
    required_precision: 0,
    size: 50,
    precision: null,
    allownull: 1,
    array_: 0,
    default_: null,
    default_is_formula: 0,
    order_: 2,
  },
];

const indexRows = [
  {
    codtable: 'ss009',
    modo: 0,
    index_id: 1,
    where_clause: 'codigo = ####',
    columnname: 'id',
    col_tipo: 1,
    col_recno: 1,
  },
];

const logger = {
  stage: () => undefined,
  info: async () => undefined,
  warn: async () => undefined,
  error: async () => undefined,
  success: async () => undefined,
};

function fakeClient(existingColumns: string[]): { client: PgClient; executed: string[] } {
  const executed: string[] = [];
  const client = {
    query: async (sql: unknown) => {
      const s = String(sql);
      executed.push(s);
      if (s.includes('information_schema.columns')) {
        return { rows: existingColumns.map((c) => ({ column_name: c })), rowCount: existingColumns.length };
      }
      if (s.includes("select codtable, modo from public.ss009")) {
        return { rows: [{ codtable: 'SS009', modo: 0 }], rowCount: 1 };
      }
      if (s.includes('from public.ss036')) {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('ss013') && s.includes('ss121')) {
        return { rows: indexRows, rowCount: 1 };
      }
      if (s.includes('ss012') && s.includes('ss009')) {
        return { rows: ss009Columns, rowCount: 2 };
      }
      if (s.includes("relkind = 'i'")) return { rows: [], rowCount: 0 };
      if (s.includes("relkind in ('r', 'p')")) return { rows: [{ exists: 1 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    on: () => undefined,
    release: async () => undefined,
  } as unknown as PgClient;
  return { client, executed };
}

function fakePool(client: PgClient): PgPool {
  return {
    connect: async () => client,
    end: async () => undefined,
  } as unknown as PgPool;
}

describe('applyObjects - stage tables (UpdateTables subset)', () => {
  it('adiciona colunas ausentes com ALTER TABLE ADD COLUMN', async () => {
    console.log(
      '  [TEST] applyObjects > adiciona colunas ausentes com ALTER TABLE ADD COLUMN',
    );
    const { client, executed } = fakeClient(['id']);
    const summary = await applyObjects(fakePool(client), cfg, logger, {
      dryRun: false,
      stages: ['tables'],
      withRoutines: false,
      failFast: false,
    });
    expect(summary.stages).toHaveLength(1);
    expect(summary.stages[0]?.created).toBe(1);
    expect(summary.stages[0]?.failed).toBe(0);
    expect(executed.some((s) => s.includes('alter table public."ss009" add column "nome"'))).toBe(true);
  });

  it('pula tabela que ja tem todas as colunas', async () => {
    console.log('  [TEST] applyObjects > pula tabela que ja tem todas as colunas');
    const { client, executed } = fakeClient(['id', 'nome']);
    const summary = await applyObjects(fakePool(client), cfg, logger, {
      dryRun: false,
      stages: ['tables'],
      withRoutines: false,
      failFast: false,
    });
    expect(summary.stages[0]?.skipped).toBe(1);
    expect(summary.stages[0]?.created).toBe(0);
    expect(executed.some((s) => s.includes('add column'))).toBe(false);
  });
});

describe('applyObjects - stage indexes', () => {
  it('transpil marcadores na where clause do indice', async () => {
    console.log('  [TEST] applyObjects > transpila marcadores na where clause do indice');
    const { client, executed } = fakeClient([]);
    const summary = await applyObjects(fakePool(client), cfg, logger, {
      dryRun: false,
      stages: ['indexes'],
      withRoutines: false,
      failFast: false,
    });
    expect(summary.stages[0]?.created).toBe(1);
    expect(summary.stages[0]?.failed).toBe(0);
    expect(
      executed.some(
        (s) => s.includes('create index "idx_ss009_1"') && s.includes('where (codigo = 0000)'),
      ),
    ).toBe(true);
  });
});
