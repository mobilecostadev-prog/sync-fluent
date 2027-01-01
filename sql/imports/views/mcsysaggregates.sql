drop view if exists mcsysaggregates;
create view mcsysaggregates as
select 
    proc.oid as id, proc.proname as procname,
    sys_paramfunction(proc.oid) as param
from 
    pg_proc proc
join 
    pg_depend dep on 
    dep.objid = proc.oid
join 
    pg_proc ref on 
    ref.oid = dep.refobjid
where 
    proc.prokind = 'a';