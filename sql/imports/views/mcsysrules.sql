drop view if exists mcsysrules;
create view mcsysrules as
    select 
        tablename, rulename, definition
    from 
        pg_rules
    where 
        schemaname = 'public';