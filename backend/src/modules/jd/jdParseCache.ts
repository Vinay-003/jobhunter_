import crypto from 'node:crypto';
import pool from '../../config/database.js';
import { env } from '../../config/env.js';
import { parseJd, type ParsedJobDescription, type RequirementGroup } from './jdParser.js';
import { fetchModelExtraction, mergeModelExtraction, type ModelExtractorOptions } from './jdModelExtractor.js';

/**
 * Content-addressed cache for MODEL-merged JD parses.
 *
 * Keyed by sha256(exact extractor text) + extractor version, mirroring the
 * embedding cache pattern. Heuristic-only results are never cached (a
 * sidecar outage must not poison the cache; heuristic re-parse is ~1ms).
 * All database errors fail open to a fresh parse, so the feature is safe
 * before migration 016 is applied. The full JD text is never stored: the
 * `rawText` field is stripped before INSERT and restored from the input
 * text on a hit (the hash already binds the row to that exact text).
 *
 * Cached JSON is untrusted input: migration 016/017 restrict the table to
 * the backend role, but a malformed or poisoned row must never reach the
 * ranking/matching code, which assumes well-typed arrays and strings.
 * Rows that fail shape validation are treated as a miss and deleted.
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

const MAX_CACHED_ITEMS = 5000;
const MAX_CACHED_STRING_CHARS = 10_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Array-of-strings field, or null when the shape is not trustworthy. */
function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_CACHED_ITEMS) return null;
  if (!value.every((item) => typeof item === 'string' && item.length <= MAX_CACHED_STRING_CHARS)) return null;
  return value as string[];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length <= MAX_CACHED_STRING_CHARS ? value : null;
}

function yearsOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 120 ? value : null;
}

function sanitizedGroups(value: unknown): RequirementGroup[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_CACHED_ITEMS) return undefined;
  const out: RequirementGroup[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) continue;
    const allOf = stringArray(item.allOf);
    const anyOf = stringArray(item.anyOf);
    if (!allOf || !anyOf) continue;
    if (typeof item.required !== 'boolean') continue;
    out.push({
      allOf, anyOf, required: item.required,
      confidence: typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? Math.min(1, Math.max(0, item.confidence)) : 0.5,
      evidence: stringOrNull(item.evidence) ?? '',
      start: typeof item.start === 'number' && Number.isFinite(item.start) && item.start >= 0 ? item.start : 0,
      end: typeof item.end === 'number' && Number.isFinite(item.end) && item.end >= 0 ? item.end : 0,
    });
  }
  return out;
}

type CachedExperienceEvidence = NonNullable<ParsedJobDescription['experienceEvidence']>;

function sanitizedExperienceEvidence(value: unknown): CachedExperienceEvidence | undefined {
  if (!isPlainObject(value) || typeof value.text !== 'string') return undefined;
  if (stringOrNull(value.text) === null) return undefined;
  const min = yearsOrNull(value.min);
  if (min === null) return undefined;
  return {
    text: value.text,
    min,
    max: yearsOrNull(value.max),
    mandatory: value.mandatory === true,
    professionalOnly: value.professionalOnly === true,
  };
}

const SENIORITIES = new Set(['intern', 'entry', 'mid', 'senior', 'principal', 'junior', 'lead']);

/**
 * Validate a stored row into a ParsedJobDescription, or null when the core
 * fields are not trustworthy (caller treats null as a cache miss).
 * `rawText` always comes from the current input, never from the row.
 */
function sanitizeCachedParse(value: unknown, text: string): ParsedJobDescription | null {
  if (!isPlainObject(value)) return null;
  const requiredSkills = stringArray(value.requiredSkills);
  const preferredSkills = stringArray(value.preferredSkills);
  const responsibilities = stringArray(value.responsibilities);
  if (!requiredSkills || !preferredSkills || !responsibilities) return null;
  const evidence: ParsedJobDescription['responsibilityEvidence'] = [];
  if (Array.isArray(value.responsibilityEvidence)) {
    for (const item of value.responsibilityEvidence.slice(0, MAX_CACHED_ITEMS)) {
      if (!isPlainObject(item) || typeof item.text !== 'string' || stringOrNull(item.text) === null) continue;
      evidence.push({
        text: item.text,
        start: typeof item.start === 'number' && Number.isFinite(item.start) && item.start >= 0 ? item.start : 0,
        end: typeof item.end === 'number' && Number.isFinite(item.end) && item.end >= 0 ? item.end : 0,
        confidence: typeof item.confidence === 'number' && Number.isFinite(item.confidence)
          ? Math.min(1, Math.max(0, item.confidence)) : 0.5,
      });
    }
  }
  return {
    title: stringOrNull(value.title),
    seniority: (typeof value.seniority === 'string' && SENIORITIES.has(value.seniority)
      ? value.seniority : null) as ParsedJobDescription['seniority'],
    requiredSkills, preferredSkills, responsibilities,
    yearsExperience: yearsOrNull(value.yearsExperience),
    minYears: yearsOrNull(value.minYears),
    maxYears: yearsOrNull(value.maxYears),
    requirementGroups: sanitizedGroups(value.requirementGroups),
    responsibilityEvidence: evidence,
    experienceEvidence: sanitizedExperienceEvidence(value.experienceEvidence),
    domainTerms: stringArray(value.domainTerms) ?? [],
    rawText: text,
  };
}

export async function parseJdCached(
  text: string,
  opts: ModelExtractorOptions & { db?: Query } = {},
): Promise<JdParseResult> {
  // Mirror fetchModelExtraction's gate: a disabled extractor must not serve
  // model parses from cache either.
  const enabled = opts.enabled ?? env.JD_MODEL_EXTRACTION_ENABLED === 'true';
  if (!enabled) return { parsed: parseJd(text), source: 'heuristic' };
  const db = opts.db ?? pool;
  const hash = jdParseCacheKey(text);
  try {
    const { rows } = await db.query(
      'SELECT parsed_json FROM jd_parse_cache WHERE content_hash=$1 AND extractor_version=$2',
      [hash, JD_EXTRACTOR_VERSION],
    );
    const cached = rows[0]?.parsed_json;
    if (cached !== undefined && cached !== null) {
      const sanitized = sanitizeCachedParse(cached, text);
      if (sanitized) return { parsed: sanitized, source: 'cache' };
      // Malformed/poisoned row: evict (best-effort) so the fresh parse below
      // can be cached instead of the bad row blocking it forever.
      console.warn('[jdParseCache] discarding malformed cached parse');
      try {
        await db.query(
          'DELETE FROM jd_parse_cache WHERE content_hash=$1 AND extractor_version=$2',
          [hash, JD_EXTRACTOR_VERSION],
        );
      } catch { /* eviction is best-effort; the fresh parse still stands */ }
    }
  } catch {
    // Fail open: missing table (pre-migration) or DB hiccup -> fresh parse.
  }
  const base = parseJd(text);
  const model = await fetchModelExtraction(text, opts);
  if (!model) return { parsed: base, source: 'heuristic' };
  const merged = mergeModelExtraction(base, model);
  try {
    const storable: Record<string, unknown> = { ...merged };
    delete storable.rawText; // full JD text is never persisted in the cache
    await db.query(
      `INSERT INTO jd_parse_cache (content_hash, extractor_version, parsed_json)
       VALUES ($1, $2, $3::jsonb) ON CONFLICT (content_hash, extractor_version) DO NOTHING`,
      [hash, JD_EXTRACTOR_VERSION, JSON.stringify(storable)],
    );
  } catch {
    // Cache write is best-effort; the parse result still stands.
  }
  return { parsed: merged, source: 'model' };
}
