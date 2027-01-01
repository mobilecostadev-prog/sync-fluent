import type { AppConfig } from './config.js';

/**
 * Fluent tenant suffix rules (analysis §10.1):
 *   modo 0 -> shared/system table: no suffix
 *   modo 1 -> per company: <company>000
 *   modo 2 -> per company + branch: <company><branch 3 digits>
 */
export function suffixForModo(
  modo: number,
  cfg: Pick<AppConfig, 'company' | 'branch'>,
): string {
  switch (modo) {
    case 0:
      return '';
    case 1:
      return `${cfg.company}000`;
    case 2:
      return `${cfg.company}${cfg.branch}`;
    default:
      throw new Error(`Unsupported Fluent modo: ${String(modo)}`);
  }
}

export function physicalTableBase(codtable: string): string {
  return codtable.trim().toLowerCase();
}

export function physicalTableName(
  codtable: string,
  modo: number,
  cfg: Pick<AppConfig, 'company' | 'branch'>,
): string {
  return `${physicalTableBase(codtable)}${suffixForModo(modo, cfg)}`;
}

export function physicalRoutineName(
  rotina: string,
  modo: number,
  cfg: Pick<AppConfig, 'company' | 'branch'>,
): string {
  return `${rotina.trim().toLowerCase()}${suffixForModo(modo, cfg)}`;
}

export function physicalSequenceName(
  seqname: string,
  modo: number,
  cfg: Pick<AppConfig, 'company' | 'branch'>,
): string {
  return `${seqname.trim().toLowerCase()}${suffixForModo(modo, cfg)}_seq`;
}

/** Identifier quoting, always use with already-normalized lowercase names. */
export function qi(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function qname(schema: string, name: string): string {
  return `${qi(schema)}.${qi(name)}`;
}

export function ql(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function quoteColumnList(fields: string): string {
  return fields
    .split(',')
    .map((f) => f.trim().toLowerCase())
    .filter(Boolean)
    .map(qi)
    .join(', ');
}

export function sqlTypeFromSs086(row: {
  pg_datatype: string;
  required_length: number;
  required_precision: number;
  size?: number | null;
  precision?: number | null;
}): string {
  let type = row.pg_datatype.trim();
  if (row.required_length === 1) {
    type += `(${row.size ?? 0}`;
    if (row.required_precision === 1) {
      type += `, ${row.precision ?? 0}`;
    }
    type += ')';
  }
  return type;
}

export function truncateSql(sql: string, max = 20000): string {
  return sql.length <= max ? sql : `${sql.slice(0, max)}\n/* ... truncated (${sql.length} chars) ... */`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
