drop view if exists mcsysviews;
create view mcsysviews as
    select
        viewname, 0 as viewtype
    from
        pg_views
    where
        schemaname = 'public' and
        viewname !~ '^mcsys' and
        viewname !~ '^pg'
    union
    select
        matviewname, 1
    from
        pg_matviews
    where
        schemaname = 'public' and
        matviewname !~ '^mcsys' and
        matviewname !~ '^pg';