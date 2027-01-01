drop view if exists mcsyssequences;

create or replace view mcsyssequences as
    select 
        sequence_name "sequence"
    from
        information_schema.sequences 
    where
        sequence_schema = 'public';