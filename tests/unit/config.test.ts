import { describe, it, expect } from 'vitest';
import { maskUrl, describeTenant } from '../../src/config.ts';

describe('maskUrl', () => {
  it('oculta a senha da URL', () => {
    console.log('  [TEST] maskUrl > oculta a senha da URL');
    expect(maskUrl('postgresql://user:secret@host:5432/db')).toBe(
      'postgresql://user:***@host:5432/db',
    );
  });

  it('URL sem senha retorna igual', () => {
    console.log('  [TEST] maskUrl > URL sem senha retorna igual');
    expect(maskUrl('postgresql://user@host:5432/db')).toBe('postgresql://user@host:5432/db');
  });

  it('URL invalida retorna placeholder', () => {
    console.log('  [TEST] maskUrl > URL invalida retorna placeholder');
    expect(maskUrl('not-a-url')).toBe('<invalid-url>');
  });
});

describe('describeTenant', () => {
  it('descrive company e branch com sufixos', () => {
    console.log('  [TEST] describeTenant > descrive company e branch com sufixos');
    expect(describeTenant({ company: '0000', branch: '001' })).toBe(
      'company=0000 (shared suffix 0000000), branch=0000001',
    );
  });

  it('company de 1 caractere', () => {
    console.log('  [TEST] describeTenant > company de 1 caractere');
    expect(describeTenant({ company: 'A', branch: '002' })).toBe(
      'company=A (shared suffix A000), branch=A002',
    );
  });
});
