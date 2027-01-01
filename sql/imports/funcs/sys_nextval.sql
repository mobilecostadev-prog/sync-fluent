Create or Replace Function sys_nextval(
    in in_codtable varchar, 
    in in_columnname varchar, 
    in in_where text, 
    out outres Integer ) 
As 
$$ 
Declare 
    seqExec     refCursor; 
    cComando    text; 
Begin 
    cComando:= format('select coalesce(max(%s),0) + 1 from %s;', in_columnname, in_codtable);

    if in_where is not null then 
        cComando:= format('%s where %s', cComando, in_where);
    end if; 

    open seqExec for 
        execute cComando; 

    fetch seqExec into outres; 

    close seqExec; 
End;
$$ language plpgsql;