CREATE OR REPLACE VIEW public.mcsystables
AS SELECT tablename
   FROM pg_tables
  WHERE schemaname = 'public'::name;