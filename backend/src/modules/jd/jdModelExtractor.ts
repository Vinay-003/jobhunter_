import { env } from '../../config/env.js';
import { parseJd, type ParsedJobDescription, type RequirementGroup } from './jdParser.js';
import { normalizeSkill } from '../parsing/skillNormalizer.js';

/**
 * Optional Dataglif + JobBERT-CRF extraction via the Python sidecar
 * (`backend/python/jd_extract_service.py`). Gated OFF unless
 * JD_MODEL_EXTRACTION_ENABLED=true and JD_EXTRACT_SERVICE_URL is set.
 * Any failure (disabled, unreachable, timeout, malformed payload) falls
 * back to the heuristic `parseJd` — live behavior is preserved when the
 * sidecar is unavailable. Model output is merged as a superset of the
 * heuristic parse (union of skills/duties/groups), never a replacement
 * that can drop heuristic findings.
 */

export type ModelExtraction = {
  requiredSkills: string[];
  preferredSkills: string[];
  responsibilities: string[];
  responsibilityEvidence: Array<{ text: string; start: number; end: number; confidence: number }>;
  requirementGroups: RequirementGroup[];
  yearsExperience: number | null;
  mode?: string;
};

export type ModelExtractorOptions = {
  enabled?: boolean;
  serviceUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
};

/** Hard cap on sidecar array sizes processed per field: legitimate output
 *  for a <=50k-char JD is far below this, and an unbounded payload would
 *  otherwise be scanned item-by-item against the full JD text. */
const MAX_MODEL_ITEMS = 1000;

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_MODEL_ITEMS).filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim());
}

/**
 * Years counts the JD text literally supports near "years/yrs", as both the
 * floor and ceiling of any decimal mention ("2.5+ years" supports 2 and 3,
 * never 5 re-anchored from the fractional digit, and never a count that
 * appears nowhere in the text).
 */
function textualYears(text: string): Set<number> {
  const accepted = new Set<number>();
  const re = /(?<![\d.])(\d{1,2}(?:\.\d+)?)(?!\d)\s*(?:\+|[-–—]|to)?\s*(?:\d{1,2}(?:\.\d+)?\s*)?\+?\s*(?:years?|yrs?)\b/gi;
  for (const match of text.matchAll(re)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) { accepted.add(Math.floor(value)); accepted.add(Math.ceil(value)); }
  }
  return accepted;
}

/**
 * Extractive validation: the sidecar is a span extractor, so every skill /
 * duty it reports must literally occur in the submitted JD (case-insensitive),
 * and every offset span must slice back to its reported text. Bounds-only
 * checks (the previous behavior) accepted hallucinated skills, groups whose
 * offsets point at unrelated text, and evidence whose [start,end) does not
 * contain the claimed text — all of which flow into matcher scoring.
 * Comparison is trim-tolerant because the Python producer strips duty /
 * evidence strings while keeping the source offsets of the untrimmed slice.
 */
/**
 * Boundary-aware occurrence: a plain substring check accepts "Java" inside
 * "JavaScript" or "Rust" inside "trustworthy". An occurrence counts only
 * when the neighbouring characters are not alphanumeric (string edges ok).
 */
function occursInText(sourceLower: string, needleLower: string): boolean {
  if (!needleLower) return false;
  let idx = sourceLower.indexOf(needleLower);
  while (idx >= 0) {
    const before = idx > 0 ? sourceLower[idx - 1] : '';
    const afterIdx = idx + needleLower.length;
    const after = afterIdx < sourceLower.length ? sourceLower[afterIdx] : '';
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    idx = sourceLower.indexOf(needleLower, idx + 1);
  }
  return false;
}

function stringsInText(value: unknown, sourceLower: string): string[] {
  return strings(value).filter(item => occursInText(sourceLower, item.toLowerCase()));
}

/** Trim whitespace from span bounds so slice(start, end) === reported text. */
function trimmedBounds(source: string, start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  while (s < e && /\s/.test(source[s])) s += 1;
  while (e > s && /\s/.test(source[e - 1])) e -= 1;
  return [s, e];
}

function sanitizedEvidence(value: unknown, source: string): ModelExtraction['responsibilityEvidence'] {
  if (!Array.isArray(value)) return [];
  const out: ModelExtraction['responsibilityEvidence'] = [];
  for (const item of value.slice(0, MAX_MODEL_ITEMS)) {
    if (!item || typeof item !== 'object') continue;
    const { text, start, end, confidence } = item as Record<string, unknown>;
    if (typeof text !== 'string' || !text.trim()) continue;
    if (typeof start !== 'number' || typeof end !== 'number') continue;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > source.length) continue;
    const [s, e] = trimmedBounds(source, start, end);
    if (source.slice(s, e) !== text.trim()) continue;
    out.push({ text: text.trim(), start: s, end: e, confidence: typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? confidence : 0.8 });
  }
  return out;
}

function sanitizedGroups(value: unknown, source: string): RequirementGroup[] {
  if (!Array.isArray(value)) return [];
  const out: RequirementGroup[] = [];
  for (const item of value.slice(0, MAX_MODEL_ITEMS)) {
    if (!item || typeof item !== 'object') continue;
    const g = item as Record<string, unknown>;
    const allOf = strings(g.allOf);
    const anyOf = strings(g.anyOf);
    if (!allOf.length && !anyOf.length) continue;
    // A group without a real span is not evidence: previously missing/invalid
    // offsets silently became a fabricated [0, 0) span.
    if (typeof g.start !== 'number' || typeof g.end !== 'number') continue;
    if (!Number.isInteger(g.start) || !Number.isInteger(g.end) || g.start < 0 || g.end <= g.start || g.end > source.length) continue;
    if (typeof g.required !== 'boolean') continue;
    const [s, e] = trimmedBounds(source, g.start, g.end);
    const skills = [...allOf, ...anyOf];
    // Bound the slice BEFORE copying/lowercasing/scanning it, so a
    // whole-JD span is rejected without paying for the scans.
    const skillChars = skills.reduce((n, skill) => n + skill.length, 0);
    if (e - s > skillChars + 32 * skills.length + 64) continue;
    const slice = source.slice(s, e);
    const sliceLower = slice.toLowerCase();
    if (!skills.every(skill => occursInText(sliceLower, skill.toLowerCase()))) continue;
    // Require explicit evidence equal to the slice, and bound the slice so
    // a whole-JD span cannot fabricate arbitrary groupings.
    if (typeof g.evidence !== 'string' || !g.evidence.trim()) continue;
    const evidence = g.evidence.trim();
    if (evidence !== slice) continue;
    out.push({
      allOf, anyOf, required: g.required,
      confidence: typeof g.confidence === 'number' && g.confidence >= 0 && g.confidence <= 1 ? g.confidence : 0.7,
      evidence,
      start: s, end: e,
    });
  }
  return out;
}

/** Fetch model extraction from the sidecar. Returns null on any failure. */
export async function fetchModelExtraction(
  text: string,
  opts: ModelExtractorOptions = {},
): Promise<ModelExtraction | null> {
  const enabled = opts.enabled ?? env.JD_MODEL_EXTRACTION_ENABLED === 'true';
  const serviceUrl = (opts.serviceUrl ?? env.JD_EXTRACT_SERVICE_URL ?? '').replace(/\/$/, '');
  if (!enabled || !serviceUrl || !text.trim()) return null;
  const timeoutMs = Math.min(60_000, Math.max(1_000, Math.floor(opts.timeoutMs ?? env.JD_EXTRACT_TIMEOUT_MS ?? 15_000) || 15_000));
  const doFetch = opts.fetchFn ?? fetch;
  try {
    const response = await doFetch(`${serviceUrl}/api/jd/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.json() as Record<string, unknown>;
    const sourceLower = text.toLowerCase();
    const requiredSkills = stringsInText(body.requiredSkills, sourceLower);
    // Required wins over preferred for duplicate mentions (essential +
    // preferred statements of the same skill are common in real JDs).
    const requiredKeys = new Set(requiredSkills.map(skill => skillKey(skill)));
    const preferredSkills = stringsInText(body.preferredSkills, sourceLower)
      .filter(skill => !requiredKeys.has(skillKey(skill)));
    const responsibilities = stringsInText(body.responsibilities, sourceLower);
    const responsibilityEvidence = sanitizedEvidence(body.responsibilityEvidence, text);
    const requirementGroups = sanitizedGroups(body.requirementGroups, text);
    // Range alone is not evidence: the count must literally occur in the JD
    // near years/yrs (floor or ceiling of a decimal mention). An invented
    // count (e.g. 60 for a JD that mentions no tenure) is dropped.
    const candidateYears = typeof body.yearsExperience === 'number' && Number.isInteger(body.yearsExperience) && body.yearsExperience > 0 && body.yearsExperience <= 60 ? body.yearsExperience : null;
    const yearsExperience = candidateYears !== null && textualYears(text).has(candidateYears) ? candidateYears : null;
    if (!requiredSkills.length && !preferredSkills.length && !responsibilities.length
      && !responsibilityEvidence.length && !requirementGroups.length && yearsExperience === null) return null;
    return {
      requiredSkills,
      preferredSkills,
      responsibilities,
      responsibilityEvidence,
      requirementGroups,
      yearsExperience,
      mode: typeof body.mode === 'string' ? body.mode : undefined,
    };
  } catch {
    return null;
  }
}

function skillKey(skill: string): string {
  return normalizeSkill(skill).toLowerCase();
}

/** Merge model extraction over the heuristic parse as a deduped superset. */
export function mergeModelExtraction(base: ParsedJobDescription, model: ModelExtraction): ParsedJobDescription {
  const requiredKeys = new Set<string>();
  const requiredSkills: string[] = [];
  for (const skill of [...model.requiredSkills, ...base.requiredSkills]) {
    const key = skillKey(skill);
    if (key && !requiredKeys.has(key)) { requiredKeys.add(key); requiredSkills.push(skill); }
  }
  const preferredSkills: string[] = [];
  const seenPreferred = new Set<string>();
  for (const skill of [...model.preferredSkills, ...base.preferredSkills]) {
    const key = skillKey(skill);
    if (key && !requiredKeys.has(key) && !seenPreferred.has(key)) { seenPreferred.add(key); preferredSkills.push(skill); }
  }
  const responsibilityTexts: string[] = [];
  const seenResp = new Set<string>();
  for (const s of [...model.responsibilities, ...base.responsibilities]) {
    const trimmed = s.trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !seenResp.has(key)) { seenResp.add(key); responsibilityTexts.push(trimmed); }
  }
  // Model evidence carries exact trimmed spans; prefer it over the
  // heuristic whole-line spans on text collision.
  const evidenceByText = new Map<string, NonNullable<ParsedJobDescription['responsibilityEvidence']>[number]>();
  for (const item of [...model.responsibilityEvidence, ...(base.responsibilityEvidence ?? [])]) {
    const key = item.text.trim().toLowerCase();
    if (key && !evidenceByText.has(key)) evidenceByText.set(key, item);
  }
  // Normalize granularity: explode heuristic allOf composites into
  // singletons so model singletons and heuristic composites do not
  // double-count the same skills in the coverage denominator.
  const expand = (group: RequirementGroup): RequirementGroup[] => {
    if (group.allOf.length > 1 && group.anyOf.length === 0) {
      return group.allOf.map(skill => ({ ...group, allOf: [skill], anyOf: [], evidence: skill }));
    }
    return [group];
  };
  const groupKeys = new Set<string>();
  const requirementGroups: RequirementGroup[] = [];
  for (const raw of [...model.requirementGroups, ...(base.requirementGroups ?? [])]) {
    for (const group of expand(raw)) {
      const skills = [...group.allOf, ...group.anyOf];
      // Preferred groups fully subsumed by required skills double-count:
      // the skill is already required; its preferred shadow adds nothing.
      if (!group.required && skills.length > 0 && skills.every(skill => requiredKeys.has(skillKey(skill)))) continue;
      const key = `${group.required ? 'r' : 'p'}:A:${group.allOf.map(skillKey).sort().join(',')}|Y:${group.anyOf.map(skillKey).sort().join(',')}`;
      if (groupKeys.has(key)) continue;
      groupKeys.add(key);
      requirementGroups.push(group);
    }
  }
  return {
    ...base,
    requiredSkills,
    preferredSkills,
    responsibilities: responsibilityTexts,
    responsibilityEvidence: [...evidenceByText.values()],
    requirementGroups,
    yearsExperience: base.yearsExperience ?? model.yearsExperience,
    minYears: base.minYears ?? model.yearsExperience,
  };
}

/**
 * Parse a JD with the model when enabled and available; otherwise the
 * heuristic parser. Never throws. Use only on single-JD paths — the
 * model costs ~3 s/job and must not sit on the batch ranking hot path.
 */
export async function parseJdWithOptionalModel(
  text: string,
  opts: ModelExtractorOptions = {},
): Promise<ParsedJobDescription> {
  const base = parseJd(text);
  const model = await fetchModelExtraction(text, opts);
  return model ? mergeModelExtraction(base, model) : base;
}

export default parseJdWithOptionalModel;
