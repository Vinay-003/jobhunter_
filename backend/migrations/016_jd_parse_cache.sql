-- Content-addressed cache for model-merged JD parses (jdParseCache.ts).
-- Keyed by extractor text hash so the same posting parsed for many users
-- runs at most once per extractor version. Heuristic-only parses are
-- never stored here (see jdParseCache.ts).
CREATE TABLE IF NOT EXISTS public.jd_parse_cache (
  content_hash CHAR(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  extractor_version TEXT NOT NULL,
  parsed_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (content_hash, extractor_version)
);

-- The Express backend accesses this table through its PostgreSQL role.
-- Supabase client roles have no direct access (same hardening as 013/014):
-- without this, the publishable anon key could read or poison cached parses
-- through the Data API, and jdParseCache would serve them to every user.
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
