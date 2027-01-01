import { describe, it, expect } from 'vitest';
import { fetchExistingColumns } from '../../src/db/connections.ts';
import type { PgClient } from '../../src/db/connections.ts';

function fakeClient(rows: unknown[]): PgClient {
  return {
    query: async () => ({ rows, rowCount: rows.length }),
  } as unknown as PgClient;
}

describe('fetchExistingColumns', () => {
  it('retorna nomes de colunas em lowercase', () => {
    console.log('  [TEST] fetchExistingColumns > retorna nomes de colunas em lowercase');
    const client = fakeClient([{ column_name: 'Id' }, { column_name: 'NOME' }, { column_name: 'saldo' }]);
    return fetchExistingColumns(client, 'public', 'ss009').then((cols) => {
      expect(cols).toEqual(['id', 'nome', 'saldo']);
    });
  });

  it('retorna vazio quando a tabela nao tem colunas', () => {
    console.log('  [TEST] fetchExistingColumns > retorna vazio quando a tabela nao tem colunas');
    const client = fakeClient([]);
    return fetchExistingColumns(client, 'public', 'vazia').then((cols) => {
      expect(cols).toEqual([]);
    });
  });
});
