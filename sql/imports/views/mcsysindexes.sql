drop view if exists mcsysindexes;
create View mcsysindexes as 
    select 
        schemaname, tablename, indexname, tablespace 
    from 
        pg_catalog.pg_indexes 
    where 
        schemaname = 'public' and 
        indexname ~ '^idx';