drop view if exists mcsysconstraints;
create view mcsysconstraints as
    select 
        pg_class.relname as codtable, pg_constraint.conname as constname,
        pg_constraint.contype as type
    from 
        pg_constraint
    left join 
        pg_class on 
        pg_constraint.conrelid = pg_class.oid and 
        pg_class.relkind = 'r'
    where 
        pg_constraint.conname like 'mcerr%';