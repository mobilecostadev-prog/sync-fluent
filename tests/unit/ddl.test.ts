import { describe, it, expect } from 'vitest';
import {
  buildAddColumnDDL,
  buildCompositeTypeDDL,
  buildDomainDDL,
  buildColumnDefinition,
  buildTableDDL,
  buildSequenceDDL,
  buildOperatorDDL,
  buildIndexName,
  buildIndexDDL,
  buildConstraintName,
  buildConstraintTableName,
  buildFkTableName,
  buildConstraintDDL,
  buildRuleName,
  buildRuleDDL,
  buildTriggerDDL,
  buildTableGrantDDL,
  expectedTriggerFunctionSignature,
} from '../../src/engine/ddl.ts';
import type {
  CompositeTypeRow,
  DomainRow,
  TableColumnRow,
  TableDefinition,
  OperatorRow,
  IndexRow,
  IndexColumnRow,
  ConstraintRow,
  RuleRow,
  TriggerDefinitionRow,
} from '../../src/engine/metadata.ts';
import type { AppConfig } from '../src/config.ts';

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

function col(overrides: Partial<TableColumnRow> = {}): TableColumnRow {
  return {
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
    ...overrides,
  };
}

describe('buildCompositeTypeDDL', () => {
  it('gera CREATE TYPE com atributos', () => {
    console.log('  [TEST] buildCompositeTypeDDL > gera CREATE TYPE com atributos');
    const type: CompositeTypeRow = {
      name: 'my_type',
      attributes: [
        { attribute: 'nome', pg_datatype: 'varchar', required_length: 1, required_precision: 0, size: 50, precision: null },
        { attribute: 'ativo', pg_datatype: 'boolean', required_length: 0, required_precision: 0, size: null, precision: null },
      ],
    };
    const ddl = buildCompositeTypeDDL(type);
    expect(ddl).toContain('create type public."my_type" as (');
    expect(ddl).toContain('  "nome" varchar(50)');
    expect(ddl).toContain('  "ativo" boolean');
    expect(ddl).toMatch(/\);$/);
  });

  it('lança erro sem atributos', () => {
    console.log('  [TEST] buildCompositeTypeDDL > lança erro sem atributos');
    expect(() => buildCompositeTypeDDL({ name: 'empty', attributes: [] })).toThrow(
      'Composite type empty has no attributes in ss120.',
    );
  });
});

describe('buildDomainDDL', () => {
  it('gera CREATE DOMAIN simples', () => {
    console.log('  [TEST] buildDomainDDL > gera CREATE DOMAIN simples');
    const domain: DomainRow = {
      domain_name: 'my_domain',
      allownull: 1,
      default_: null,
      validate: null,
      pg_datatype: 'varchar',
      size: 100,
      precision: null,
      required_length: 1,
      required_precision: 0,
    };
    const ddl = buildDomainDDL(domain);
    expect(ddl).toBe('create domain public."my_domain" as varchar(100);');
  });

  it('inclui default quando presente', () => {
    console.log('  [TEST] buildDomainDDL > inclui default quando presente');
    const domain: DomainRow = {
      domain_name: 'my_domain',
      allownull: 1,
      default_: "'x'",
      validate: null,
      pg_datatype: 'varchar',
      size: 10,
      precision: null,
      required_length: 1,
      required_precision: 0,
    };
    expect(buildDomainDDL(domain)).toContain("default 'x'");
  });

  it('inclui check quando validate presente', () => {
    console.log('  [TEST] buildDomainDDL > inclui check quando validate presente');
    const domain: DomainRow = {
      domain_name: 'my_domain',
      allownull: 1,
      default_: null,
      validate: "value > 0",
      pg_datatype: 'integer',
      size: null,
      precision: null,
      required_length: 0,
      required_precision: 0,
    };
    expect(buildDomainDDL(domain)).toContain('constraint "my_domain_check" check (value > 0)');
  });
});

describe('buildColumnDefinition', () => {
  it('coluna inteira not null', () => {
    console.log('  [TEST] buildColumnDefinition > coluna inteira not null');
    expect(buildColumnDefinition(col({ columnname: 'id', pg_datatype: 'integer', allownull: 0 }))).toBe(
      '  "id" integer not null',
    );
  });

  it('coluna varchar com default literal', () => {
    console.log('  [TEST] buildColumnDefinition > coluna varchar com default literal');
    const c = col({
      columnname: 'nome',
      pg_datatype: 'varchar',
      required_length: 1,
      size: 100,
      default_: 'x',
      datatype: 'V',
      allownull: 1,
    });
    expect(buildColumnDefinition(c)).toBe('  "nome" varchar(100) default \'x\'');
  });

  it('coluna array bidimensional', () => {
    console.log('  [TEST] buildColumnDefinition > coluna array bidimensional');
    const c = col({ columnname: 'm', pg_datatype: 'varchar', array_: 2, allownull: 1 });
    expect(buildColumnDefinition(c)).toBe('  "m" varchar[][]');
  });
});

describe('buildTableDDL', () => {
  it('gera CREATE TABLE com colunas e tablespace', () => {
    console.log('  [TEST] buildTableDDL > gera CREATE TABLE com colunas e tablespace');
    const table: TableDefinition = {
      codtable: 'ss009',
      modo: 0,
      columns: [
        col({ columnname: 'id', pg_datatype: 'integer', allownull: 0 }),
        col({ columnname: 'nome', pg_datatype: 'varchar', required_length: 1, size: 50, allownull: 1 }),
      ],
    };
    const ddl = buildTableDDL(table, cfg);
    expect(ddl).toBe('create table public."ss009" (\n  "id" integer not null,\n  "nome" varchar(50)\n);');
  });

  it('lança erro sem colunas', () => {
    console.log('  [TEST] buildTableDDL > lança erro sem colunas');
    expect(() => buildTableDDL({ codtable: 'x', modo: 0, columns: [] }, cfg)).toThrow(
      'Table x has no active columns in ss012.',
    );
  });
});

describe('buildSequenceDDL', () => {
  it('gera CREATE SEQUENCE', () => {
    console.log('  [TEST] buildSequenceDDL > gera CREATE SEQUENCE');
    expect(buildSequenceDDL('myseq', 1, 1)).toBe('create sequence public."myseq" increment by 1 start with 1;');
  });
});

describe('buildOperatorDDL', () => {
  it('gera CREATE OPERATOR', () => {
    console.log('  [TEST] buildOperatorDDL > gera CREATE OPERATOR');
    const op: OperatorRow = { name: '+', larg: 'varchar', rarg: 'varchar', rotina: 'sys_op_add' };
    expect(buildOperatorDDL(op, 'sys_op_add')).toBe(
      'create operator + (leftarg = varchar, rightarg = varchar, procedure = public."sys_op_add");',
    );
  });

  it('rejeita nome de operador invalido', () => {
    console.log('  [TEST] buildOperatorDDL > rejeita nome de operador invalido');
    const op: OperatorRow = { name: 'bad name', larg: 'int', rarg: 'int', rotina: 'x' };
    expect(() => buildOperatorDDL(op, 'public.x')).toThrow('Invalid operator name in ss128');
  });
});

describe('buildIndexName / buildIndexDDL', () => {
  it('nome do indice segue padrao idx_tabela_id', () => {
    console.log('  [TEST] buildIndexName > nome do indice segue padrao idx_tabela_id');
    const index: IndexRow = {
      codtable: 'ss009',
      modo: 0,
      index_id: 1,
      where_clause: null,
      columns: [{ columnname: 'id', col_tipo: 1, col_recno: 1 }],
    };
    expect(buildIndexName(index, cfg)).toBe('idx_ss009_1');
  });

  it('DDL com ASC/DESC e tablespace', () => {
    console.log('  [TEST] buildIndexDDL > DDL com ASC/DESC e tablespace');
    const index: IndexRow = {
      codtable: 'ss009',
      modo: 0,
      index_id: 1,
      where_clause: 'ativo = 1',
      columns: [
        { columnname: 'id', col_tipo: 1, col_recno: 1 },
        { columnname: 'nome', col_tipo: 0, col_recno: 2 },
      ],
    };
    const ddl = buildIndexDDL(index, cfg);
    expect(ddl).toContain('create index "idx_ss009_1" on public."ss009" ("id" ASC, "nome" DESC)');
    expect(ddl).toContain('where (ativo = 1)');
  });
});

describe('buildConstraintName / buildConstraintTableName / buildFkTableName', () => {
  it('nome da constraint mcerr_<constname>[_<sufixo>]', () => {
    console.log('  [TEST] buildConstraintName > nome da constraint mcerr_<constname>[_<sufixo>]');
    const con: ConstraintRow = {
      codtable: 'ss009',
      modo: 2,
      constname: 'pk_ss009',
      fktable: null,
      fkmodo: null,
      onupdate: null,
      ondelete: null,
      check_stmt: null,
      tipo: 1,
      fields: 'id',
      fkfields: null,
    };
    expect(buildConstraintName(con, cfg)).toBe('mcerr_pk_ss009_0000001');
    expect(buildConstraintTableName(con, cfg)).toBe('ss0090000001');
  });

  it('nome da tabela FK aplica fkmodo', () => {
    console.log('  [TEST] buildFkTableName > nome da tabela FK aplica fkmodo');
    const con: ConstraintRow = {
      codtable: 'ss009',
      modo: 0,
      constname: 'fk_x',
      fktable: 'ss012',
      fkmodo: 1,
      onupdate: 1,
      ondelete: 1,
      check_stmt: null,
      tipo: 2,
      fields: 'a',
      fkfields: 'b',
    };
    expect(buildFkTableName(con, cfg)).toBe('ss0120000000');
  });
});

describe('buildConstraintDDL', () => {
  const baseCon: ConstraintRow = {
    codtable: 'ss009',
    modo: 0,
    constname: 'pk_test',
    fktable: null,
    fkmodo: null,
    onupdate: null,
    ondelete: null,
    check_stmt: null,
    tipo: 1,
    fields: 'id',
    fkfields: null,
  };

  it('PK', () => {
    console.log('  [TEST] buildConstraintDDL > PK');
    expect(buildConstraintDDL({ ...baseCon, tipo: 1 }, cfg)).toBe(
      'alter table public."ss009" add constraint "mcerr_pk_test" primary key ("id");',
    );
  });

  it('UNIQUE', () => {
    console.log('  [TEST] buildConstraintDDL > UNIQUE');
    expect(buildConstraintDDL({ ...baseCon, tipo: 4, constname: 'uq_test' }, cfg)).toBe(
      'alter table public."ss009" add constraint "mcerr_uq_test" unique ("id");',
    );
  });

  it('CHECK', () => {
    console.log('  [TEST] buildConstraintDDL > CHECK');
    expect(
      buildConstraintDDL(
        { ...baseCon, tipo: 3, constname: 'chk_test', check_stmt: "saldo > 0" },
        cfg,
        undefined,
      ),
    ).toBe('alter table public."ss009" add constraint "mcerr_chk_test" check (saldo > 0);');
  });

  it('FK com ON UPDATE/ON DELETE', () => {
    console.log('  [TEST] buildConstraintDDL > FK com ON UPDATE/ON DELETE');
    const fk: ConstraintRow = {
      ...baseCon,
      tipo: 2,
      constname: 'fk_test',
      fktable: 'ss012',
      fkmodo: 0,
      onupdate: 2,
      ondelete: 1,
      fields: 'ss012_id',
      fkfields: 'id',
    };
    const ddl = buildConstraintDDL(fk, cfg);
    expect(ddl).toContain('foreign key ("ss012_id") references public."ss012" ("id")');
    expect(ddl).toContain('on update cascade on delete restrict deferrable;');
  });
});

describe('buildRuleName / buildRuleDDL', () => {
  const rule: RuleRow = {
    rule: 'r1',
    codtable: 'ss009',
    modo: 0,
    event: 1,
    action: 0,
    where_clause: null,
    stmt: "do something",
  };

  it('nome da regra segue padrao', () => {
    console.log('  [TEST] buildRuleName > nome da regra segue padrao');
    expect(buildRuleName(rule, cfg)).toBe('r1_ss009_1');
  });

  it('DDL INSERT also', () => {
    console.log('  [TEST] buildRuleDDL > DDL INSERT also');
    expect(buildRuleDDL(rule, cfg)).toContain('create rule "r1_ss009_1" as on insert to public."ss009" do also');
  });

  it('DDL DELETE nothing sem stmt', () => {
    console.log('  [TEST] buildRuleDDL > DDL DELETE nothing sem stmt');
    const del: RuleRow = { ...rule, event: 3, action: 2, stmt: null };
    expect(buildRuleDDL(del, cfg)).toContain('on delete to public."ss009" do nothing;');
  });
});

describe('buildTriggerDDL', () => {
  const def: TriggerDefinitionRow = {
    rotina: 'trg_ins',
    descri: null,
    stmt: null,
    action: 1,
    insere: 1,
    altera: 0,
    deleta: 0,
    rmodo: 0,
    codtable: 'ss009',
    tmodo: 0,
  };

  it('BEFORE INSERT', () => {
    console.log('  [TEST] buildTriggerDDL > BEFORE INSERT');
    expect(buildTriggerDDL(def, cfg)).toBe(
      'create trigger "trg_ins" before insert on public."ss009" for each row execute procedure public."trg_ins"();',
    );
  });

  it('AFTER UPDATE OR DELETE', () => {
    console.log('  [TEST] buildTriggerDDL > AFTER UPDATE OR DELETE');
    const upd: TriggerDefinitionRow = { ...def, action: 0, insere: 0, altera: 1, deleta: 1 };
    expect(buildTriggerDDL(upd, cfg)).toContain('after update or delete on public."ss009"');
  });

  it('sem eventos lança erro', () => {
    console.log('  [TEST] buildTriggerDDL > sem eventos lança erro');
    const none: TriggerDefinitionRow = { ...def, insere: 0, altera: 0, deleta: 0 };
    expect(() => buildTriggerDDL(none, cfg)).toThrow('no events');
  });
});

describe('buildTableGrantDDL', () => {
  it('retorna null sem role', () => {
    console.log('  [TEST] buildTableGrantDDL > retorna null sem role');
    expect(buildTableGrantDDL('t', '')).toBeNull();
  });

  it('gera GRANT com role', () => {
    console.log('  [TEST] buildTableGrantDDL > gera GRANT com role');
    expect(buildTableGrantDDL('t', 'myrole')).toBe('grant all on table public."t" to group "myrole";');
  });
});

describe('expectedTriggerFunctionSignature', () => {
  const def: TriggerDefinitionRow = {
    rotina: 'trg_x',
    descri: null,
    stmt: null,
    action: 1,
    insere: 1,
    altera: 0,
    deleta: 0,
    rmodo: 0,
    codtable: 'ss009',
    tmodo: 0,
  };
  it('retorna public.funcao()', () => {
    console.log('  [TEST] expectedTriggerFunctionSignature > retorna public.funcao()');
    expect(expectedTriggerFunctionSignature(def, cfg)).toBe('public.trg_x()');
  });
});

describe('buildAddColumnDDL', () => {
  it('gera ALTER TABLE ADD COLUMN para coluna ausente', () => {
    console.log('  [TEST] buildAddColumnDDL > gera ALTER TABLE ADD COLUMN para coluna ausente');
    const c = col({
      columnname: 'nome',
      pg_datatype: 'varchar',
      required_length: 1,
      size: 50,
      allownull: 1,
    });
    expect(buildAddColumnDDL('ss009', c)).toBe('alter table public."ss009" add column "nome" varchar(50);');
  });

  it('mantem not null e tipos variados', () => {
    console.log('  [TEST] buildAddColumnDDL > mantem not null e tipos variados');
    const c = col({ columnname: 'id', pg_datatype: 'integer', allownull: 0 });
    expect(buildAddColumnDDL('t', c)).toBe('alter table public."t" add column "id" integer not null;');
  });
});
