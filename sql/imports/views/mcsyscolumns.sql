drop view if exists mcsyscolumns;
create or replace view mcsyscolumns as 
    select
        table_name codtable, column_name columnname, 
        case
            when is_nullable = 'YES' then 1
        else 
            0
        end allownull,
        column_default default_
    from 
        information_schema."columns"
    where
        table_schema = 'public';