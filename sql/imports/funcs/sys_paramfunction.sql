Create or Replace Function sys_paramfunction( 
    in In_oid oid, 
    out xParamFunction varchar) 
As 
$$ 
Declare 
    iParam  integer; 
    iParams integer; 
    xParam  varchar; 
Begin 
    xParamFunction = '';

    select 
        pronargs 
    into 
        iParams 
    from 
        pg_proc 
    where 
        oid = in_oid; 

    If iParams = Null Then 
        iParams:= -1; 
    Else 
        iParams:= iParams -1; 
    End If;

    for iParam in 0..iParams loop 
        select 
            pg_type.typname 
        into 
            xParam 
        from 
            pg_proc
        join 
            pg_type on 
            pg_type.oid = proargtypes[iParam] 
        where 
            pg_proc.oid = in_oid; 
            
        if xParam = 'varchar' Or xParam = 'timestamp' then 
            xParam:= '"' || xParam || '"'; 
        end if; 
        
        if iParam < iParams Then 
            xParam:= xParam || ','; 
        end if; 

        xParamFunction:= xParamFunction || xParam; 
    end loop; 
end; 
$$ language plpgsql