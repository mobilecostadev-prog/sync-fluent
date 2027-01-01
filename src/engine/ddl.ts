import type { AppConfig } from '../config.js';
import {
  physicalRoutineName,
  physicalSequenceName,
  physicalTableName,
  qi,
  ql,
  quoteColumnList,
  sqlTypeFromSs086,
  suffixForModo,
} from '../identifier.js';
import type {
  CompositeTypeRow,
  ConstraintRow,
  DomainRow,
  IndexRow,
  OperatorRow,
  RuleRow,
  SequenceRow,
  TableColumnRow,
  TableDefinition,
  TriggerDefinitionRow,
} from './metadata.js';

export type Tenant = Pick<AppConfig, 'company' | 'branch'>;

function checkIdentifier(value: string, label: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(value)) {
    throw new Error(`${label} contains an invalid identifier: ${value}`);
  }
  return value;
}

function tablespaceClause(name: string, label: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  return ` tablespace ${qi(checkIdentifier(trimmed, label))}`;
}

export function buildCompositeTypeDDL(type: CompositeTypeRow): string {
  const attrs = type.attributes.map((attr) => {
    const sqlType = sqlTypeFromSs086({
      pg_datatype: attr.pg_datatype,
      required_length: attr.required_length,
      required_precision: attr.required_precision,
      size: attr.size,
      precision: attr.precision,
    });
    return `  ${qi(attr.attribute.trim().toLowerCase())} ${sqlType}`;
  });
  if (attrs.length === 0) {
    throw new Error(`Composite type ${type.name} has no attributes in ss120.`);
  }
  return `create type public.${qi(type.name.trim().toLowerCase())} as (\n${attrs.join(',\n')}\n);`;
}

export function buildDomainDDL(domain: DomainRow): string {
  const name = domain.domain_name.trim().toLowerCase();
  const sqlType = sqlTypeFromSs086({
    pg_datatype: domain.pg_datatype,
    required_length: domain.required_length,
    required_precision: domain.required_precision,
    size: domain.size,
    precision: domain.precision,
  });
  let ddl = `create domain public.${qi(name)} as ${sqlType}`;
  const def = (domain.default_ ?? '').trim();
  if (def !== '') ddl += ` default ${def}`;
  const validate = (domain.validate ?? '').trim();
  if (validate !== '') {
    ddl += ` constraint ${qi(`${name}_check`)} check (${validate})`;
  }
  ddl += ';';
  return ddl;
}

const LITERAL_DEFAULT_KINDS = new Set(['V', 'M', 'D']);

export function buildColumnDefinition(col: TableDefinition['columns'][number]): string {
  let dtype = sqlTypeFromSs086({
    pg_datatype: col.pg_datatype,
    required_length: col.required_length,
    required_precision: col.required_precision,
    size: col.size,
    precision: col.precision,
  });
  const arr = Number(col.array_ ?? 0);
  if (arr === 1) dtype += '[]';
  else if (arr === 2) dtype += '[][]';
  else if (arr !== 0) throw new Error(`Unsupported array_ value ${String(col.array_)} on ${col.codtable}.${col.columnname}`);

  let def = `  ${qi(col.columnname.trim().toLowerCase())} ${dtype}`;
  const rawDefault = (col.default_ ?? '').trim();
  if (rawDefault !== '') {
    const formula = Number(col.default_is_formula ?? 0) === 1;
    const needsQuote = (LITERAL_DEFAULT_KINDS.has(col.datatype) && !formula) || arr !== 0;
    def += ` default ${needsQuote ? ql(rawDefault) : rawDefault}`;
  }
  if (Number(col.allownull ?? 0) !== 1) def += ' not null';
  return def;
}

/** ALTER TABLE ... ADD COLUMN for a column missing from an existing table (UpdateTables subset). */
export function buildAddColumnDDL(tableName: string, col: TableColumnRow): string {
  return `alter table public.${qi(tableName)} add column ${buildColumnDefinition(col).trimStart()};`;
}

export function buildTableDDL(table: TableDefinition, cfg: AppConfig): string {
  if (table.columns.length === 0) {
    throw new Error(`Table ${table.codtable} has no active columns in ss012.`);
  }
  const name = physicalTableName(table.codtable, table.modo, cfg);
  const cols = table.columns.map(buildColumnDefinition);
  const ts = tablespaceClause(cfg.tablespaceTables, 'APP_TABLESPACE_TABLES');
  return `create table public.${qi(name)} (\n${cols.join(',\n')}\n)${ts};`;
}

export function buildTableGrantDDL(tableName: string, role: string): string | null {
  if (!role.trim()) return null;
  return `grant all on table public.${qi(tableName)} to group ${qi(checkIdentifier(role, 'APP_ROLE'))};`;
}

export function buildSequenceDDL(seqName: string, increment: number, start: number): string {
  return `create sequence public.${qi(seqName)} increment by ${Math.trunc(increment)} start with ${Math.trunc(start)};`;
}

export function sequenceRowName(row: SequenceRow, cfg: Tenant): string {
  return physicalSequenceName(row.seqname, row.modo, cfg);
}

export function buildOperatorDDL(op: OperatorRow, physicalProcedure: string): string {
  const name = op.name.trim();
  if (!/^[+\-*/<>=~!@#%^&|`?]+$/.test(name)) {
    throw new Error(`Invalid operator name in ss128: ${name}`);
  }
  return `create operator ${name} (leftarg = ${op.larg.trim()}, rightarg = ${op.rarg.trim()}, procedure = public.${qi(physicalProcedure)});`;
}

export function buildIndexName(index: IndexRow, cfg: Tenant): string {
  const table = physicalTableName(index.codtable, index.modo, cfg);
  return `idx_${table}_${index.index_id}`;
}

export function buildIndexDDL(index: IndexRow, cfg: AppConfig, transpiledWhere?: string): string {
  if (index.columns.length === 0) {
    throw new Error(`Index ${index.codtable}/${index.index_id} has no columns in ss121.`);
  }
  const tableName = physicalTableName(index.codtable, index.modo, cfg);
  const indexName = buildIndexName(index, cfg);
  const cols = index.columns
    .map(
      (c) =>
        `${qi(c.columnname.trim().toLowerCase())} ${Number(c.col_tipo) === 1 ? 'ASC' : 'DESC'}`,
    )
    .join(', ');
  const ts = tablespaceClause(cfg.tablespaceIndex, 'APP_TABLESPACE_INDEX');
  let where = '';
  const rawWhere = (transpiledWhere ?? index.where_clause ?? '').trim();
  if (rawWhere !== '') where = ` where (${rawWhere})`;
  return `create index ${qi(indexName)} on public.${qi(tableName)} (${cols})${ts}${where};`;
}

export function buildConstraintName(con: ConstraintRow, cfg: Tenant): string {
  const suffix = suffixForModo(con.modo, cfg);
  return `mcerr_${con.constname.trim().toLowerCase()}${suffix ? `_${suffix}` : ''}`;
}

export function buildConstraintTableName(con: ConstraintRow, cfg: Tenant): string {
  return physicalTableName(con.codtable, con.modo, cfg);
}

export function buildFkTableName(con: ConstraintRow, cfg: Tenant): string {
  if (!con.fktable) throw new Error(`Constraint ${con.constname} has no fktable.`);
  return physicalTableName(con.fktable, con.fkmodo ?? 0, cfg);
}

const FK_ACTION: Record<number, string> = {
  1: 'restrict',
  2: 'cascade',
  3: 'set null',
  4: 'set default',
};

function fkAction(value: number | null, label: string): string {
  const v = Number(value ?? 0);
  if (v === 0) return 'no action';
  const action = FK_ACTION[v];
  if (!action) throw new Error(`Unsupported ${label} value: ${String(value)}`);
  return action;
}

export function buildConstraintDDL(
  con: ConstraintRow,
  cfg: AppConfig,
  transpiledCheck?: string,
): string {
  const tableName = buildConstraintTableName(con, cfg);
  const conName = buildConstraintName(con, cfg);
  const prefix = `alter table public.${qi(tableName)} add constraint ${qi(conName)} `;

  switch (con.tipo) {
    case 1: {
      const fields = con.fields ?? '';
      if (!fields.trim()) throw new Error(`Primary key ${con.constname} has no fields.`);
      return `${prefix}primary key (${quoteColumnList(fields)})${tablespaceUseIndex(cfg.tablespaceUnique, 'APP_TABLESPACE_UNIQUE')};`;
    }
    case 4: {
      const fields = con.fields ?? '';
      if (!fields.trim()) throw new Error(`Unique constraint ${con.constname} has no fields.`);
      return `${prefix}unique (${quoteColumnList(fields)})${tablespaceUseIndex(cfg.tablespaceUnique, 'APP_TABLESPACE_UNIQUE')};`;
    }
    case 3: {
      const expr = (transpiledCheck ?? con.check_stmt ?? '').trim();
      if (!expr) throw new Error(`Check constraint ${con.constname} has no check_stmt.`);
      return `${prefix}check (${expr});`;
    }
    case 2: {
      const fields = con.fields ?? '';
      const fkFields = con.fkfields ?? '';
      if (!fields.trim() || !fkFields.trim()) {
        throw new Error(`Foreign key ${con.constname} has no fields/fkfields.`);
      }
      const fkTable = buildFkTableName(con, cfg);
      const onUpdate = fkAction(con.onupdate, 'onupdate');
      const onDelete = fkAction(con.ondelete, 'ondelete');
      return (
        `${prefix}foreign key (${quoteColumnList(fields)}) ` +
        `references public.${qi(fkTable)} (${quoteColumnList(fkFields)}) ` +
        `on update ${onUpdate} on delete ${onDelete} deferrable;`
      );
    }
    default:
      throw new Error(`Unsupported constraint tipo ${con.tipo} (${con.constname}).`);
  }
}

function tablespaceUseIndex(name: string, label: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  return ` using index tablespace ${qi(checkIdentifier(trimmed, label))}`;
}

export function buildRuleName(rule: RuleRow, cfg: Tenant): string {
  const suffix = suffixForModo(rule.modo, cfg);
  return `${rule.rule.trim().toLowerCase()}_${rule.codtable.trim().toLowerCase()}${suffix}_${rule.event}`;
}

const RULE_EVENT: Record<number, string> = { 0: 'select', 1: 'insert', 2: 'update', 3: 'delete' };
const RULE_ACTION: Record<number, string> = { 0: 'also', 1: 'instead', 2: 'nothing' };

export function buildRuleDDL(rule: RuleRow, cfg: AppConfig, transpiledStmt?: string): string {
  const event = RULE_EVENT[rule.event];
  const action = RULE_ACTION[rule.action];
  if (!event) throw new Error(`Unsupported rule event ${rule.event} on ${rule.rule}.`);
  if (!action) throw new Error(`Unsupported rule action ${rule.action} on ${rule.rule}.`);
  const name = buildRuleName(rule, cfg);
  const tableName = physicalTableName(rule.codtable, rule.modo, cfg);
  let ddl = `create rule ${qi(name)} as on ${event} to public.${qi(tableName)}`;
  const where = (rule.where_clause ?? '').trim();
  if (where !== '') ddl += ` where (${where})`;
  ddl += ` do ${action}`;
  if (rule.action < 2) {
    const stmt = (transpiledStmt ?? rule.stmt ?? '').trim();
    if (stmt !== '') ddl += ` ${stmt}`;
  }
  return `${ddl};`;
}

export function buildTriggerFunctionName(def: TriggerDefinitionRow, cfg: Tenant): string {
  return physicalRoutineName(def.rotina, def.tmodo, cfg);
}

export function buildTriggerTableName(def: TriggerDefinitionRow, cfg: Tenant): string {
  return physicalTableName(def.codtable, def.tmodo, cfg);
}

export function buildTriggerDDL(def: TriggerDefinitionRow, cfg: AppConfig): string {
  const name = buildTriggerFunctionName(def, cfg);
  const table = buildTriggerTableName(def, cfg);
  const timing = Number(def.action ?? 0) === 1 ? 'before' : 'after';
  const events: string[] = [];
  if (Number(def.insere ?? 0) === 1) events.push('insert');
  if (Number(def.altera ?? 0) === 1) events.push('update');
  if (Number(def.deleta ?? 0) === 1) events.push('delete');
  if (events.length === 0) {
    throw new Error(`Trigger ${def.rotina} on ${def.codtable} has no events (insere/altera/deleta).`);
  }
  return (
    `create trigger ${qi(name)} ${timing} ${events.join(' or ')} ` +
    `on public.${qi(table)} for each row execute procedure public.${qi(name)}();`
  );
}

/** Checks that a routine/routine definition physical name matches the target trigger. */
export function expectedTriggerFunctionSignature(def: TriggerDefinitionRow, cfg: Tenant): string {
  return `public.${buildTriggerFunctionName(def, cfg)}()`;
}
