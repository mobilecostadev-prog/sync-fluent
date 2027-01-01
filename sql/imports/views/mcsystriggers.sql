drop view if exists mcsystriggers;
create View mcsystriggers as
    select 
        a.tgname, b.relname as tablename
    from 
        pg_trigger a
    join 
        pg_class b on 
        b.oid = a.tgrelid and 
        b.relkind = 'r'
    where 
        not a.tgisinternal;