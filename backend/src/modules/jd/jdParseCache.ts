import crypto from 'node:crypto';
import pool from '../../config/database.js';
import { parseJd, type ParsedJobDescription } from './jdParser.js';
import { fetchModelExtraction, mergeModelExtraction, type ModelExtractorOptions } from './jdModelExtractor.js';

/**
 * Content-addressed cache for MODEL-merged JD parses.
 *
 * Keyed by sha256(exact extractor text) + extractor version, mirroring the
 * embedding cache pattern. Heuristic-only results are never cached (a
 * sidecar outage must not poison the cache; heuristic re-parse is ~1ms).
 * All database errors fail open to a fresh parse, so the feature is safe
 * before migration 016 is applied. JD text itself is never stored beyond
 * the parsed output columns already produced by the heuristic parser.
 */
export const JD_EXTRACTOR_VERSION = 'dataglif-jobbert-crf-v1+merge-v2';

type Query = { query(sql: string, params: unknown[]): Promise<{ rows: any[] }> };

export type JdParseResult = {
  parsed: ParsedJobDescription;
  source: 'cache' | 'model' | 'heuristic';
};

export function jdParseCacheKey(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export async function parseJdCached(
  text: string,
  opts: ModelExtractorOptions & { db?: Query } = {},
): Promise<JdParseResult> {
  const db = opts.db ?? pool;
  const hash = jdParseCacheKey(text);
  try {
    const { rows } = await db.query(
      'SELECT parsed_json FROM jd_parse_cache WHERE content_hash=$1 AND extractor_version=$2',
      [hash, JD_EXTRACTOR_VERSION],
    );
    if (rows[0]?.parsed_json) return { parsed: rows[0].parsed_json as ParsedJobDescription, source: 'cache' };
  } catch {
    // Fail open: missing table (pre-migration) or DB hiccup -> fresh parse.
  }
  const base = parseJd(text);
  const model = await fetchModelExtraction(text, opts);
  if (!model) return { parsed: base, source: 'heuristic' };
  const merged = mergeModelExtraction(base, model);
  try {
    await db.query(
      `INSERT INTO jd_parse_cache (content_hash, extractor_version, parsed_json)
       VALUES ($1, $2, $3::jsonb) ON CONFLICT (content_hash, extractor_version) DO NOTHING`,
      [hash, JD_EXTRACTOR_VERSION, JSON.stringify(merged)],
    );
  } catch {
    // Cache write is best-effort; the parse result still stands.
  }
  return { parsed: merged, source: 'model' };
}
