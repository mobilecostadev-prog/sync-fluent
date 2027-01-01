import type { PgClient } from '../db/connections.js';
import type { AppConfig } from '../config.js';
import { suffixForModo } from '../identifier.js';

/**
 * Replica of the Fluent Delphi transpiler (TLexer / TCFDictionary) used by the
 * import engine for dictionary SQL statements.
 *
 *   ####???             standalone -> company + branch text ("0000001")
 *   ####                standalone -> company ("0000")
 *   ???                 standalone -> branch text ("001")
 *   base####???suffix   identifier -> resolve `base` in ss036 (upper case),
 *                                     compose <lower(base)><modo suffix><suffix>;
 *                                     `####000` behaves the same (the 7-char
 *                                     marker is consumed) and is also resolved
 *                                     through ss036.
 *   [(alias)]           resolve `alias` in ss009 (upper case) and compose
 *                       <lower(codtable)><modo suffix>.
 *
 * Both resolved forms are prefixed with `public.` unless the previous SQL
 * delimiter was `.`. Single-quoted strings and dollar-quoted bodies are scanned
 * with the very same rules (as in ProcessLiteralBody), which is what resolves
 * calls such as `mc_00254####???()` and `[(ss003)]` inside PL/pgSQL bodies.
 */

export class TranspileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranspileError';
  }
}

export interface DictionaryResolver {
  /** upper(codtable) -> ss009.modo */
  tables: Map<string, number>;
  /** upper(rotina) -> ss036.modo */
  routines: Map<string, number>;
}

export type Tenant = Pick<AppConfig, 'company' | 'branch'>;

export async function loadResolver(client: PgClient): Promise<DictionaryResolver> {
  try {
    const [tables, routines] = await Promise.all([
      client.query<{ codtable: string; modo: number }>(`select codtable, modo from public.ss009`),
      client.query<{ rotina: string; modo: number }>(`select rotina, modo from public.ss036`),
    ]);
    return {
      tables: new Map(tables.rows.map((r) => [r.codtable.trim().toUpperCase(), Number(r.modo)])),
      routines: new Map(routines.rows.map((r) => [r.rotina.trim().toUpperCase(), Number(r.modo)])),
    };
  } catch (err) {
    if ((err as { code?: string }).code === '42P01') {
      throw new Error(
        'Dictionary tables ss009/ss036 were not found in the destination. Run `dictionary:export` first.',
      );
    }
    throw err;
  }
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_CHAR = /[A-Za-z0-9_#?]/;
const DELIMITERS = new Set([' ', '.', ')', '(', '%', ';', '|']);

export function transpile(source: string, resolver: DictionaryResolver, tenant: Tenant): string {
  const company = tenant.company;
  const branch = tenant.branch;
  const n = source.length;
  let i = 0;
  let out = '';
  let lastDelim = '';

  const resolveTable = (rawAlias: string): string => {
    const key = rawAlias.toUpperCase();
    const modo = resolver.tables.get(key);
    if (modo === undefined) {
      throw new TranspileError(`Alias não pode ser resolvido: ${rawAlias}`);
    }
    const name = `${rawAlias.toLowerCase()}${suffixForModo(modo, tenant)}`;
    return lastDelim === '.' ? name : `public.${name}`;
  };

  const putTableName = (): void => {
    // current char is '[' and next is '('
    i += 2;
    const start = i;
    while (i < n && IDENT_CHAR.test(source[i])) i += 1;
    const value = source.slice(start, i);
    if (source[i] === ')' && source[i + 1] === ']') i += 2;
    out += resolveTable(value);
  };

  const putIdentifier = (): void => {
    const start = i;
    while (i < n && IDENT_CHAR.test(source[i])) i += 1;
    const value = source.slice(start, i);
    const hashPos = value.indexOf('####');

    if (value.length > 7 && hashPos >= 0) {
      // Delphi: StartSuffix := Pos('####', Value) + 7 (skips the 7-char marker).
      const base = value.slice(0, hashPos);
      const suffix = value.slice(hashPos + 7);
      const modo = resolver.routines.get(base.toUpperCase());
      if (modo === undefined) {
        throw new TranspileError(`Não foi possível traduzir o nome da rotina ${base}`);
      }
      const physical = `${base.toLowerCase()}${suffixForModo(modo, tenant)}${suffix}`;
      out += lastDelim === '.' ? physical : `public.${physical}`;
      return;
    }
    out += value;
  };

  /** Processes one non-delimiter character in normal or literal context. */
  const putCharOrMarker = (): void => {
    const ch = source[i];
    if (ch === '[' && source[i + 1] === '(') {
      putTableName();
      return;
    }
    if (IDENT_START.test(ch)) {
      putIdentifier();
      return;
    }
    if (ch >= '0' && ch <= '9') {
      const start = i;
      while (i < n && ((source[i] >= '0' && source[i] <= '9') || source[i] === '.')) i += 1;
      out += source.slice(start, i);
      return;
    }
    if (source.startsWith('???', i)) {
      out += branch;
      i += 3;
      return;
    }
    if (source.startsWith('####', i)) {
      out += company;
      i += 4;
      return;
    }
    out += ch;
    i += 1;
  };

  const scanLiteralBody = (endTag: string): void => {
    const isSingle = endTag === "'";
    while (i < n) {
      const ch = source[i];
      if (isSingle) {
        if (ch === "'" && source[i + 1] === "'") {
          out += "''";
          i += 2;
          continue;
        }
        if (ch === "'") {
          out += "'";
          i += 1;
          break;
        }
      } else if (source.startsWith(endTag, i)) {
        out += endTag;
        i += endTag.length;
        break;
      }
      // Inside literals Delphi runs the same identifier/alias/marker handlers.
      putCharOrMarker();
    }
  };

  while (i < n) {
    const ch = source[i];

    if (ch === "'") {
      out += "'";
      i += 1;
      scanLiteralBody("'");
      continue;
    }

    if (ch === '$') {
      if (source[i + 1] !== undefined && /[0-9]/.test(source[i + 1])) {
        out += ch;
        i += 1;
        continue;
      }
      let j = i + 1;
      while (j < n && source[j] !== '$' && IDENT_CHAR.test(source[j])) j += 1;
      if (source[j] === '$') {
        const tag = source.slice(i, j + 1);
        out += tag;
        i = j + 1;
        scanLiteralBody(tag);
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '[' && source[i + 1] === '(') {
      putTableName();
      continue;
    }

    if (IDENT_START.test(ch)) {
      putIdentifier();
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      const start = i;
      while (i < n && ((source[i] >= '0' && source[i] <= '9') || source[i] === '.')) i += 1;
      out += source.slice(start, i);
      continue;
    }

    if (source.startsWith('???', i)) {
      out += branch;
      i += 3;
      continue;
    }
    if (source.startsWith('####', i)) {
      out += company;
      i += 4;
      continue;
    }

    if (DELIMITERS.has(ch)) lastDelim = ch;
    out += ch;
    i += 1;
  }

  return out;
}

/** Finds leftover transpiler markers in a generated statement. */
export function findLeftoverMarkers(sql: string): string[] {
  const found: string[] = [];
  if (sql.includes('####')) found.push('####');
  if (sql.includes('???')) found.push('???');
  if (/\[\([A-Za-z_][A-Za-z0-9_]*\)\]/.test(sql)) found.push('[(alias)]');
  return found;
}
