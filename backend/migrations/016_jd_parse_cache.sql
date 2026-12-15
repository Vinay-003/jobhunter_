-- Content-addressed cache for model-merged JD parses (jdParseCache.ts).
-- Keyed by extractor text hash so the same posting parsed for many users
-- runs at most once per extractor version. Heuristic-only parses are
-- never stored here (see jdParseCache.ts).
CREATE TABLE IF NOT EXISTS jd_parse_cache (
  content_hash CHAR(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  extractor_version TEXT NOT NULL,
  parsed_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (content_hash, extractor_version)
);
