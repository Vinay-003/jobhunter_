-- Remediation for databases where the original migration 016 already ran
-- (creating jd_parse_cache without RLS or client-role revokes). migrate.ts
-- skips already-applied versions, so editing 016 alone cannot fix those
-- databases; this idempotent migration re-applies the restrictions from
-- 016/013/014. Safe to run on databases that already have them.
ALTER TABLE public.jd_parse_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.jd_parse_cache FROM PUBLIC;
DO $$
DECLARE client_role text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = client_role) THEN
      EXECUTE format('REVOKE ALL ON public.jd_parse_cache FROM %I', client_role);
    END IF;
  END LOOP;
END $$;
