import { describe, it, expect } from 'vitest';
import {
  extractSequenceRefs,
  buildTargetTableDDL,
} from '../../src/engine/dictionary.ts';
import type { SourceColumn, SourceTableSpec } from '../../src/engine/dictionary.ts';

describe('extractSequenceRefs', () => {
  it('extrai nextval de default expressions', () => {
    console.log('  [TEST] extractSequenceRefs > extrai nextval de default expressions');
    const columns: SourceColumn[] = [
      { name: 'id', type: 'integer', notNull: true, defaultExpr: "nextval('myseq'::regclass)", identity: '' },
      { name: 'nome', type: 'varchar', notNull: false, defaultExpr: null, identity: '' },
      { name: 'cod', type: 'integer', notNull: false, defaultExpr: "nextval('\"public\".\"other_seq\"'::regclass)", identity: '' },
    ];
    const refs = extractSequenceRefs(columns);
    expect(refs).toEqual([
      { sequence: 'myseq', column: 'id' },
      { sequence: 'other_seq', column: 'cod' },
    ]);
  });

  it('retorna vazio sem defaults', () => {
    console.log('  [TEST] extractSequenceRefs > retorna vazio sem defaults');
    expect(extractSequenceRefs([{ name: 'x', type: 'int', notNull: false, defaultExpr: null, identity: '' }])).toEqual(
      [],
    );
  });
});

describe('buildTargetTableDDL', () => {
  const spec: SourceTableSpec = {
    table: 'ss009',
    columns: [
      { name: 'id', type: 'integer', notNull: true, defaultExpr: null, identity: '' },
      { name: 'nome', type: 'varchar(50)', notNull: false, defaultExpr: null, identity: '' },
    ],
    constraints: [
      { name: 'pk_ss009', type: 'p', definition: 'PRIMARY KEY (id)' },
    ],
    sequences: [],
    primaryKey: ['id'],
  };

  it('gera CREATE TABLE com colunas e constraints', () => {
    console.log('  [TEST] buildTargetTableDDL > gera CREATE TABLE com colunas e constraints');
    const ddl = buildTargetTableDDL(spec);
    // qname produz "public"."ss009" (schema e tabela com aspas)
    expect(ddl).toContain('CREATE TABLE "public"."ss009" (');
    expect(ddl).toContain('  "id" integer NOT NULL');
    expect(ddl).toContain('  "nome" varchar(50)');
    expect(ddl).toContain('  CONSTRAINT "pk_ss009" PRIMARY KEY (id)');
    expect(ddl).toMatch(/\);$/);
  });

  it('rewrite nextval em defaults', () => {
    console.log('  [TEST] buildTargetTableDDL > rewrite nextval em defaults');
    const withSeq: SourceTableSpec = {
      ...spec,
      columns: [
        { name: 'id', type: 'integer', notNull: true, defaultExpr: "nextval('ss009_id_seq'::regclass)", identity: '' },
      ],
    };
    const ddl = buildTargetTableDDL(withSeq);
    expect(ddl).toContain("DEFAULT nextval('public.ss009_id_seq'::regclass)");
  });
});
