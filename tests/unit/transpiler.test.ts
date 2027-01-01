import { describe, it, expect } from 'vitest';
import { transpile, findLeftoverMarkers } from '../../src/engine/transpiler.ts';
import type { DictionaryResolver } from '../../src/engine/transpiler.ts';

const resolver: DictionaryResolver = {
  tables: new Map([
    ['SS009', 0],
    ['SS012', 2],
    ['SFJ', 0],
  ]),
  routines: new Map([
    ['SYS_DEFAULT', 0],
    ['MC_GETFLAG', 2],
  ]),
};

const cfg = { company: '0000', branch: '001' };

describe('transpile - marcadores standalone', () => {
  it('#### -> company', () => {
    console.log('  [TEST] transpile > #### -> company');
    expect(transpile('select #### from t', resolver, cfg)).toBe('select 0000 from t');
  });

  it('??? -> branch', () => {
    console.log('  [TEST] transpile > ??? -> branch');
    expect(transpile('select ??? from t', resolver, cfg)).toBe('select 001 from t');
  });

  it('####??? -> company + branch', () => {
    console.log('  [TEST] transpile > ####??? -> company + branch');
    expect(transpile('select ####??? from t', resolver, cfg)).toBe('select 0000001 from t');
  });
});

describe('transpile - [(alias)]', () => {
  it('resolve alias em ss009 com prefixo public.', () => {
    console.log('  [TEST] transpile > resolve alias em ss009 com prefixo public.');
    expect(transpile('select * from [(SS009)]', resolver, cfg)).toBe('select * from public.ss009');
  });

  it('alias modo 2 recebe sufixo de tenant', () => {
    console.log('  [TEST] transpile > alias modo 2 recebe sufixo de tenant');
    expect(transpile('select * from [(SS012)]', resolver, cfg)).toBe('select * from public.ss0120000001');
  });

  it('alias nao resolvavel lança erro', () => {
    console.log('  [TEST] transpile > alias nao resolvavel lança erro');
    expect(() => transpile('select * from [(UNKNOWN)]', resolver, cfg)).toThrow(
      'Alias não pode ser resolvido: UNKNOWN',
    );
  });

  it('alias após ponto nao recebe prefixo public.', () => {
    console.log('  [TEST] transpile > alias após ponto nao recebe prefixo public.');
    expect(transpile('t.[(SS009)].col', resolver, cfg)).toBe('t.ss009.col');
  });
});

describe('transpile - identificadores com #### e ???', () => {
  it('base####??? resolve rotina em ss036 com sufixo', () => {
    console.log('  [TEST] transpile > base####??? resolve rotina com sufixo');
    expect(transpile('select mc_getflag####???()', resolver, cfg)).toBe(
      'select public.mc_getflag0000001()',
    );
  });

  it('####000 tambem resolve rotina (marker de 7 chars consumido)', () => {
    console.log('  [TEST] transpile > ####000 tambem resolve rotina (marker de 7 chars consumido)');
    expect(transpile('select sys_default####000()', resolver, cfg)).toBe(
      'select public.sys_default()',
    );
  });

  it('rotina nao resolvavel lança erro', () => {
    console.log('  [TEST] transpile > rotina nao resolvavel lança erro');
    expect(() => transpile('select foo####???()', resolver, cfg)).toThrow(
      'Não foi possível traduzir o nome da rotina foo',
    );
  });

  it('#### isolados dentro de literal simples sao resolvidos', () => {
    console.log('  [TEST] transpile > #### isolados dentro de literal simples sao resolvidos');
    expect(transpile("'valor #### ???'", resolver, cfg)).toBe("'valor 0000 001'");
  });
});

describe('transpile - where clauses de indice', () => {
  it('#### na where recebe sufixo da empresa', () => {
    console.log('  [TEST] transpile > #### na where recebe sufixo da empresa');
    expect(transpile('ativo = 1 and codigo = ####', resolver, cfg)).toBe(
      'ativo = 1 and codigo = 0000',
    );
  });

  it('[(alias)] na where resolve tabela sem prefixo public apos ponto', () => {
    console.log('  [TEST] transpile > [(alias)] na where resolve tabela');
    expect(transpile('t.[(SS009)].id > 0', resolver, cfg)).toBe('t.ss009.id > 0');
  });

  it('marcador nao resolvavel na where lança erro', () => {
    console.log('  [TEST] transpile > marcador nao resolvavel na where lança erro');
    expect(() => transpile('x = [(UNKNOWN)]', resolver, cfg)).toThrow(
      'Alias não pode ser resolvido: UNKNOWN',
    );
  });
});

describe('findLeftoverMarkers', () => {
  it('deteta ####', () => {
    console.log('  [TEST] findLeftoverMarkers > deteta ####');
    expect(findLeftoverMarkers('select #### from t')).toEqual(['####']);
  });

  it('deteta ???', () => {
    console.log('  [TEST] findLeftoverMarkers > deteta ???');
    expect(findLeftoverMarkers('select ??? from t')).toEqual(['???']);
  });

  it('deteta [(alias)]', () => {
    console.log('  [TEST] findLeftoverMarkers > deteta [(alias)]');
    expect(findLeftoverMarkers('select * from [(SS009)]')).toEqual(['[(alias)]']);
  });

  it('nao detecta quando nao ha marcadores', () => {
    console.log('  [TEST] findLeftoverMarkers > nao detecta quando nao ha marcadores');
    expect(findLeftoverMarkers('select * from public."ss009"')).toEqual([]);
  });
});
