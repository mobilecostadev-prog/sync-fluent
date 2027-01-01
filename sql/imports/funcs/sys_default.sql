Create or Replace Function sys_default(  
   in in_default varchar,
   in in_codtable varchar,
   in in_columnname varchar,
   in in_datatype varchar,
   in in_modo integer,
   in in_company varchar,
   in in_branch varchar,
   in in_default_is_formula integer,
   out outres varchar )
AS $$
Declare
   fsql varchar(150);
Begin
   outres:= in_default;

   if in_default_is_formula = 1 then
      return;
   end if;

   if in_default = 'session_user' then
      outres:= 'session_user()';
   elsif in_default = 'current_timestamp' then
      outres:= 'now()';
   elsif in_default = 'localtimestamp' then
      outres:= '(' || quote_literal('now') || '::text)::timestamp without time zone';
   elsif in_datatype = 'S' then
      outres:= 'nextval(';
      fsql:= lower(in_codtable);
      if in_modo = 1 then
         fsql:= fsql || in_company || '000';
      Elsif in_modo = 2 then
         fsql:= fsql || in_company || in_branch;
      end if;
      outres:= outres || quote_literal(fsql || '_' || lower(in_columnname) || '_seq') || '::regclass)';
   elsif in_datatype = 'V' and coalesce(in_default, '') <> '' then
      outres:= quote_literal(outres) || '::character varying';
   elsif in_datatype = 'M' and coalesce(in_default, '') <> '' then
      outres:= quote_literal(outres) || '::text';
   elsif in_datatype = 'I' and coalesce(in_default, '') <> '' then
      outres:= outres::integer::varchar;
   end if;
End;
$$ LANGUAGE plpgsql;