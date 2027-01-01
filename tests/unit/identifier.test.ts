import { describe, it, expect } from 'vitest';
import {
  suffixForModo,
  physicalTableName,
  physicalRoutineName,
  physicalSequenceName,
  qi,
  ql,
  qname,
  quoteColumnList,
  sqlTypeFromSs086,
  truncateSql,
  formatDuration,
} from '../../src/identifier.ts';

const cfg = { company: '0000', branch: '001' };

describe('suffixForModo', () => {
  it('modo 0 retorna string vazia', () => {
    console.log('  [TEST] suffixForModo > modo 0 retorna string vazia');
    expect(suffixForModo(0, cfg)).toBe('');
  });

  it('modo 1 retorna company + 000', () => {
    console.log('  [TEST] suffixForModo > modo 1 retorna company + 000');
    expect(suffixForModo(1, cfg)).toBe('0000000');
  });

  it('modo 2 retorna company + branch', () => {
    console.log('  [TEST] suffixForModo > modo 2 retorna company + branch');
    expect(suffixForModo(2, cfg)).toBe('0000001');
  });

  it('modo invalido lança erro', () => {
    console.log('  [TEST] suffixForModo > modo invalido lança erro');
    expect(() => suffixForModo(9 as never, cfg)).toThrow('Unsupported Fluent modo');
  });
});

describe('physicalTableName', () => {
  it('modo 0 sem sufixo', () => {
    console.log('  [TEST] physicalTableName > modo 0 sem sufixo');
    expect(physicalTableName('ss009', 0, cfg)).toBe('ss009');
  });

  it('modo 1 com sufixo compartilhado', () => {
    console.log('  [TEST] physicalTableName > modo 1 com sufixo compartilhado');
    expect(physicalTableName('ss009', 1, cfg)).toBe('ss0090000000');
  });

  it('modo 2 com sufixo exclusivo', () => {
    console.log('  [TEST] physicalTableName > modo 2 com sufixo exclusivo');
    expect(physicalTableName('ss009', 2, cfg)).toBe('ss0090000001');
  });

  it('normaliza para lowercase', () => {
    console.log('  [TEST] physicalTableName > normaliza para lowercase');
    expect(physicalTableName('SS009', 0, cfg)).toBe('ss009');
  });
});

describe('physicalRoutineName', () => {
  it('modo 0 sem sufixo', () => {
    console.log('  [TEST] physicalRoutineName > modo 0 sem sufixo');
    expect(physicalRoutineName('sys_default', 0, cfg)).toBe('sys_default');
  });

  it('modo 2 com sufixo', () => {
    console.log('  [TEST] physicalRoutineName > modo 2 com sufixo');
    expect(physicalRoutineName('sys_default', 2, cfg)).toBe('sys_default0000001');
  });
});

describe('physicalSequenceName', () => {
  it('adiciona sufixo _seq', () => {
    console.log('  [TEST] physicalSequenceName > adiciona sufixo _seq');
    expect(physicalSequenceName('myseq', 0, cfg)).toBe('myseq_seq');
  });

  it('modo 2 com sufixo de tenant', () => {
    console.log('  [TEST] physicalSequenceName > modo 2 com sufixo de tenant');
    expect(physicalSequenceName('myseq', 2, cfg)).toBe('myseq0000001_seq');
  });
});

describe('qi (quote identifier)', () => {
  it('envolve com aspas duplas', () => {
    console.log('  [TEST] qi > envolve com aspas duplas');
    expect(qi('mytable')).toBe('"mytable"');
  });

  it('escapa aspas duplas internas dobrando-as', () => {
    console.log('  [TEST] qi > escapa aspas duplas internas dobrando-as');
    expect(qi('my"table')).toBe('"my""table"');
  });
});

describe('ql (quote literal)', () => {
  it('envolve com aspas simples', () => {
    console.log('  [TEST] ql > envolve com aspas simples');
    expect(ql("o'brien")).toBe("'o''brien'");
  });
});

describe('qname', () => {
  it('qualifica schema.nome', () => {
    console.log('  [TEST] qname > qualifica schema.nome');
    expect(qname('public', 'mytable')).toBe('"public"."mytable"');
  });
});

describe('quoteColumnList', () => {
  it('divide por virgula e aspa cada coluna', () => {
    console.log('  [TEST] quoteColumnList > divide por virgula e aspa cada coluna');
    expect(quoteColumnList('id, nome, saldo')).toBe('"id", "nome", "saldo"');
  });

  it('ignora colunas vazias', () => {
    console.log('  [TEST] quoteColumnList > ignora colunas vazias');
    expect(quoteColumnList('id,,nome,')).toBe('"id", "nome"');
  });
});

describe('sqlTypeFromSs086', () => {
  it('tipo sem tamanho', () => {
    console.log('  [TEST] sqlTypeFromSs086 > tipo sem tamanho');
    expect(sqlTypeFromSs086({ pg_datatype: 'integer', required_length: 0, required_precision: 0 })).toBe(
      'integer',
    );
  });

  it('tipo com tamanho', () => {
    console.log('  [TEST] sqlTypeFromSs086 > tipo com tamanho');
    expect(
      sqlTypeFromSs086({ pg_datatype: 'varchar', required_length: 1, required_precision: 0, size: 50 }),
    ).toBe('varchar(50)');
  });

  it('tipo com precisao', () => {
    console.log('  [TEST] sqlTypeFromSs086 > tipo com precisao');
    expect(
      sqlTypeFromSs086({
        pg_datatype: 'numeric',
        required_length: 1,
        required_precision: 1,
        size: 10,
        precision: 2,
      }),
    ).toBe('numeric(10, 2)');
  });
});

describe('truncateSql', () => {
  it('nao trunca quando abaixo do limite', () => {
    console.log('  [TEST] truncateSql > nao trunca quando abaixo do limite');
    const sql = 'select 1';
    expect(truncateSql(sql)).toBe(sql);
  });

  it('trunca e avisa quando excede o limite', () => {
    console.log('  [TEST] truncateSql > trunca e avisa quando excede o limite');
    const longSql = 'x'.repeat(30000);
    const result = truncateSql(longSql, 20000);
    expect(result.length).toBeLessThan(longSql.length);
    expect(result).toContain('truncated');
  });
});

describe('formatDuration', () => {
  it('ms abaixo de 1s', () => {
    console.log('  [TEST] formatDuration > ms abaixo de 1s');
    expect(formatDuration(500)).toBe('500ms');
  });

  it('s com duas casas decimais acima de 1s', () => {
    console.log('  [TEST] formatDuration > s com duas casas decimais acima de 1s');
    expect(formatDuration(1500)).toBe('1.50s');
    expect(formatDuration(1234)).toBe('1.23s');
  });
});
