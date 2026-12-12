-- The Express backend accesses these tables through its PostgreSQL role.
-- Supabase client roles have no direct access to JobHunter application tables.
DO $$
DECLARE
  table_name text;
  client_role text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'analyses', 'embedding_cache', 'external_api_usage', 'job_applications',
    'job_embeddings', 'job_search_cache', 'jobs', 'keepalive_pings', 'otps',
    'recommendation_runs', 'recommendations', 'resume_embeddings', 'resume_profiles',
    'resumes', 'schema_migrations', 'sessions', 'user_job_preferences', 'users'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM PUBLIC', table_name);
    FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = client_role) THEN
        EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.%I FROM %I', table_name, client_role);
      END IF;
    END LOOP;
  END LOOP;
END $$;
