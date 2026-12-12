CREATE TABLE public.resume_file_deletions (
  bucket text NOT NULL,
  object_path text NOT NULL,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, object_path)
);

ALTER TABLE public.resume_file_deletions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.resume_file_deletions FROM PUBLIC;
DO $$
DECLARE client_role text;
BEGIN
  FOREACH client_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = client_role) THEN
      EXECUTE format('REVOKE ALL ON public.resume_file_deletions FROM %I', client_role);
    END IF;
  END LOOP;
END $$;

CREATE FUNCTION public.queue_resume_file_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.storage_bucket IS NOT NULL AND OLD.storage_object_path IS NOT NULL THEN
    INSERT INTO public.resume_file_deletions (bucket, object_path)
      VALUES (OLD.storage_bucket, OLD.storage_object_path) ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END $$;

CREATE TRIGGER queue_resume_file_deletion
AFTER DELETE ON public.resumes
FOR EACH ROW EXECUTE FUNCTION public.queue_resume_file_deletion();

ALTER TABLE public.resumes DROP CONSTRAINT resumes_parent_resume_id_fkey;
ALTER TABLE public.resumes ADD CONSTRAINT resumes_parent_resume_id_fkey
  FOREIGN KEY (parent_resume_id) REFERENCES public.resumes(id) ON DELETE CASCADE;
