ALTER TABLE public.recommendation_runs
  ADD COLUMN resume_sha256 text,
  ADD COLUMN force_refresh boolean NOT NULL DEFAULT false,
  ADD COLUMN worker_token uuid,
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0;

CREATE INDEX recommendation_runs_pending_idx ON public.recommendation_runs (created_at, lease_until)
  WHERE status = 'running';
