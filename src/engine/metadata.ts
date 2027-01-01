import type { PgClient } from '../db/connections.js';

export interface CompositeAttributeRow {
  attribute: string;
  pg_datatype: string;
  size: number | null;
  precision: number | null;
  required_length: number;
  required_precision: number;
}

export interface CompositeTypeRow {
  name: string;
  attributes: CompositeAttributeRow[];
}

export interface DomainRow {
  domain_name: string;
  allownull: number | null;
  default_: string | null;
  validate: string | null;
  pg_datatype: string;
  size: number | null;
  precision: number | null;
  required_length: number;
  required_precision: number;
}

export interface TableColumnRow {
  codtable: string;
  modo: number;
  columnname: string;
  datatype: string;
  pg_datatype: string;
  required_length: number;
  required_precision: number;
  size: number | null;
  precision: number | null;
  allownull: number | null;
  array_: number | null;
  default_: string | null;
  default_is_formula: number | null;
  order_: number | null;
}

export interface TableDefinition {
  codtable: string;
  modo: number;
  columns: TableColumnRow[];
}

export interface SequenceRow {
  seqname: string;
  modo: number;
  increment_: number | null;
  startvalue: number | null;
  rotina: string | null;
  descri: string | null;
}

export interface OperatorRow {
  name: string;
  larg: string;
  rarg: string;
  rotina: string;
}

export interface TriggerDefinitionRow {
  rotina: string;
  descri: string | null;
  stmt: string | null;
  action: number | null;
  insere: number | null;
  altera: number | null;
  deleta: number | null;
  rmodo: number | null;
  codtable: string;
  tmodo: number;
}

export interface IndexColumnRow {
  columnname: string;
  col_tipo: number | null;
  col_recno: number | null;
}

export interface IndexRow {
  codtable: string;
  modo: number;
  index_id: number;
  where_clause: string | null;
  columns: IndexColumnRow[];
}

export interface ConstraintRow {
  codtable: string;
  modo: number;
  constname: string;
  fktable: string | null;
  fkmodo: number | null;
  onupdate: number | null;
  ondelete: number | null;
  check_stmt: string | null;
  tipo: number;
  fields: string | null;
  fkfields: string | null;
}

export interface RuleRow {
  rule: string;
  codtable: string;
  modo: number;
  event: number;
  action: number;
  where_clause: string | null;
  stmt: string | null;
}

export interface RoutineRow {
  rotina: string;
  descri: string | null;
  modo: number;
  codtable: string | null;
  stmt: string;
  tipo: number;
}

function num(v: unknown): number {
  return Number(v ?? 0);
}

export async function fetchCompositeTypes(client: PgClient): Promise<CompositeTypeRow[]> {
  const res = await client.query<{
    name: string;
    attribute: string;
    pg_datatype: string;
    size: number | null;
    precision: number | null;
    required_length: number;
    required_precision: number;
  }>(
    `select t.name, a.attribute, e.pg_datatype, a.size, a.precision,
            e.required_length, e.required_precision
       from public.ss119 t
       join public.ss120 a on a.name = t.name
       join public.ss086 e on e.datatype = a.datatype
      where t.status = 0
      order by t.name, a.order_, a.attribute`,
  );
  const map = new Map<string, CompositeTypeRow>();
  for (const r of res.rows) {
    let entry = map.get(r.name);
    if (!entry) {
      entry = { name: r.name, attributes: [] };
      map.set(r.name, entry);
    }
    entry.attributes.push({
      attribute: r.attribute,
      pg_datatype: r.pg_datatype,
      size: r.size === null ? null : num(r.size),
      precision: r.precision === null ? null : num(r.precision),
      required_length: num(r.required_length),
      required_precision: num(r.required_precision),
    });
  }
  return [...map.values()];
}

export async function fetchDomains(client: PgClient): Promise<DomainRow[]> {
  const res = await client.query<DomainRow>(
    `select a.domain_name, a.allownull, a.default_, a.validate,
            e.pg_datatype, a.size, a.precision,
            e.required_length, e.required_precision
       from public.ss023 a
       join public.ss085 d on d.recno = a.content_type
       join public.ss086 e on e.datatype = d.datatype
      where a.virtual = 0
      order by a.domain_name`,
  );
  return res.rows.map((r) => ({
    ...r,
    size: r.size === null ? null : num(r.size),
    precision: r.precision === null ? null : num(r.precision),
    required_length: num(r.required_length),
    required_precision: num(r.required_precision),
  }));
}

export async function fetchTables(client: PgClient): Promise<TableDefinition[]> {
  const res = await client.query<TableColumnRow>(
    `select b.codtable, b.modo, a.columnname, c.datatype, e.pg_datatype,
            e.required_length, e.required_precision, a.size, a.precision,
            a.allownull, a.array_, a.default_, a.default_is_formula, a.order_
       from public.ss009 b
       join public.ss012 a
         on a.codtable = b.codtable
        and a.status = 0
        and coalesce(a.expression, '') = ''
       join public.ss085 c on c.recno = a.content_type
       join public.ss086 e on e.datatype = c.datatype
      where b.table_sys = 1
        and b.status = 0
        and b."view" = 0
        and b.modo in (0, 1, 2)
      order by b.codtable, a.order_`,
  );
  const map = new Map<string, TableDefinition>();
  for (const r of res.rows) {
    const key = `${r.codtable}\u0000${r.modo}`;
    let entry = map.get(key);
    if (!entry) {
      entry = { codtable: r.codtable, modo: num(r.modo), columns: [] };
      map.set(key, entry);
    }
    entry.columns.push({
      ...r,
      modo: num(r.modo),
      required_length: num(r.required_length),
      required_precision: num(r.required_precision),
      size: r.size === null ? null : num(r.size),
      precision: r.precision === null ? null : num(r.precision),
    });
  }
  return [...map.values()];
}

export async function fetchSequences(client: PgClient): Promise<SequenceRow[]> {
  const res = await client.query<SequenceRow>(
    `select seqname, modo, increment_, startvalue, rotina, descri
       from public.ss006
      order by modo, seqname`,
  );
  return res.rows.map((r) => ({
    ...r,
    modo: num(r.modo),
    increment_: r.increment_ === null ? null : num(r.increment_),
    startvalue: r.startvalue === null ? null : num(r.startvalue),
  }));
}

export async function fetchOperators(client: PgClient): Promise<OperatorRow[]> {
  const res = await client.query<OperatorRow>(
    `select o.name, dtl.pg_datatype as larg, dtr.pg_datatype as rarg,
            lower(o.rotina) as rotina
       from public.ss128 o
       join public.ss086 dtl on dtl.datatype = o.larg
       join public.ss086 dtr on dtr.datatype = o.rarg
      order by o.name`,
  );
  return res.rows;
}

export async function fetchTriggerDefinitions(client: PgClient): Promise<TriggerDefinitionRow[]> {
  const res = await client.query<TriggerDefinitionRow>(
    `select r.rotina, r.descri, r.stmt, r.action, r.insere, r.altera, r.deleta,
            r.modo as rmodo, t.codtable, t.modo as tmodo
       from public.ss036 r
       join public.ss009 t
         on t.codtable = r.codtable
        and t.table_sys = 1
        and t.status = 0
        and t."view" = 0
        and t.modo in (0, 1, 2)
      where r.tipo = 2
        and r.status = 0
      order by t.codtable, r.rotina`,
  );
  return res.rows.map((r) => ({
    ...r,
    action: r.action === null ? null : num(r.action),
    insere: r.insere === null ? null : num(r.insere),
    altera: r.altera === null ? null : num(r.altera),
    deleta: r.deleta === null ? null : num(r.deleta),
    rmodo: r.rmodo === null ? null : num(r.rmodo),
    tmodo: num(r.tmodo),
  }));
}

export async function fetchIndexes(client: PgClient): Promise<IndexRow[]> {
  const res = await client.query<{
    codtable: string;
    modo: number;
    index_id: number;
    where_clause: string | null;
    columnname: string;
    col_tipo: number | null;
    col_recno: number | null;
  }>(
    `select a.codtable, b.modo, a.index_ as index_id, a.where_ as where_clause,
            f.columnname, f.tipo as col_tipo, f.recno as col_recno
       from public.ss013 a
       join public.ss009 b
         on b.codtable = a.codtable
        and b.table_sys = 1
        and b.status = 0
        and b."view" = 0
        and b.modo in (0, 1, 2)
       join public.ss121 f on f.codtable = a.codtable and f.index_ = a.index_
      where a.nivel = 2
        and (b."view" = 0 or b.viewtype = 1)
      order by a.codtable, a.index_, f.recno, f.columnname`,
  );
  const map = new Map<string, IndexRow>();
  for (const r of res.rows) {
    const key = `${r.codtable}\u0000${r.modo}\u0000${r.index_id}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        codtable: r.codtable,
        modo: num(r.modo),
        index_id: num(r.index_id),
        where_clause: r.where_clause,
        columns: [],
      };
      map.set(key, entry);
    }
    entry.columns.push({
      columnname: r.columnname,
      col_tipo: r.col_tipo === null ? null : num(r.col_tipo),
      col_recno: r.col_recno === null ? null : num(r.col_recno),
    });
  }
  return [...map.values()];
}

export async function fetchConstraints(client: PgClient): Promise<ConstraintRow[]> {
  const res = await client.query<ConstraintRow>(
    `select lower(a.codtable) as codtable, b.modo, lower(a.constname) as constname,
            a.fktable, c.modo as fkmodo, a.onupdate, a.ondelete, a.check_stmt,
            a.tipo, lower(a.fields) as fields, lower(a.fkfields) as fkfields
       from public.ss032 a
       join public.ss009 b
         on b.codtable = a.codtable
        and b.table_sys = 1
        and b.status = 0
        and b."view" = 0
        and b.modo in (0, 1, 2)
       left join public.ss009 c
         on c.codtable = a.fktable
        and c.status = 0
        and c."view" = 0
      where a.tipo between 1 and 4
        and a.status = 0
      order by case when a.tipo = 1 then 1
                    when a.tipo = 4 then 2
                    when a.tipo = 3 then 3
                    else 4 end,
               a.codtable, a.constname`,
  );
  return res.rows.map((r) => ({
    ...r,
    modo: num(r.modo),
    fkmodo: r.fkmodo === null ? null : num(r.fkmodo),
    onupdate: r.onupdate === null ? null : num(r.onupdate),
    ondelete: r.ondelete === null ? null : num(r.ondelete),
    tipo: num(r.tipo),
  }));
}

export async function fetchRules(client: PgClient): Promise<RuleRow[]> {
  const res = await client.query<RuleRow>(
    `select a.rule, a.codtable, b.modo, a.event, a.action,
            a.where_ as where_clause, a.stmt
       from public.ss062 a
       join public.ss009 b
         on b.codtable = a.codtable
        and b.table_sys = 1
        and b.status = 0
        and b."view" = 0
        and b.modo in (0, 1, 2)
      where a.status = 0
      order by a.event, a.codtable, a.rule`,
  );
  return res.rows.map((r) => ({
    ...r,
    modo: num(r.modo),
    event: num(r.event),
    action: num(r.action),
  }));
}

/** Global routines as selected by Delphi LoadProcedures (tipo 1, 3, 6 + 2 via ss009). */
export async function fetchRoutines(client: PgClient): Promise<RoutineRow[]> {
  const res = await client.query<RoutineRow>(
    `select rotina, descri, modo, codtable, stmt, tipo
       from public.ss036
      where status = 0
        and stmt is not null
        and tipo in (1, 3, 6)
     union
     select r.rotina, r.descri, t.modo, r.codtable, r.stmt, r.tipo
       from public.ss036 r
       join public.ss009 t on t.codtable = r.codtable
      where r.status = 0
        and r.stmt is not null
        and r.tipo = 2
      order by 3, 1`,
  );
  return res.rows.map((r) => ({ ...r, modo: num(r.modo), tipo: num(r.tipo) }));
}

export async function fetchRoutineByName(client: PgClient, rotina: string): Promise<RoutineRow | null> {
  const res = await client.query<RoutineRow>(
    `select rotina, descri, modo, codtable, stmt, tipo
       from public.ss036
      where upper(rotina) = upper($1)
        and status = 0
        and stmt is not null
      order by case when tipo = 1 then 1 else 2 end
      limit 1`,
    [rotina],
  );
  if (res.rowCount === 0) return null;
  const r = res.rows[0];
  return { ...r, modo: num(r.modo), tipo: num(r.tipo) };
}
