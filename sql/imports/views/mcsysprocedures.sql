drop view if exists mcsysprocedures;
create or replace view mcsysprocedures as
    select
        r.proname as procname,
        case
            when r.pronargs > 0 then sys_paramfunction(r.oid)
        else
            null
        end args,
        r.prokind,
        case
            when 
                exists (
                    select 
                        1 
                    from 
                        pg_trigger tg
                    where 
                        tg.tgfoid = r.oid and 
                        not tg.tgisinternal) then 2
            else 
                1
            end return_type
    from
        pg_catalog.pg_proc r
    join
        pg_catalog.pg_language l on
        l."oid" = r.prolang and
        l.lanname = 'plpgsql'
    join
        pg_catalog.pg_namespace s on
        s."oid" = r.pronamespace and
        s.nspname = 'public'
    left join
        pg_type c on
        c.oid = r.prorettype;