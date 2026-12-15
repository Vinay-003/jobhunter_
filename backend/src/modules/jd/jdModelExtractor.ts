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

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim());
}

function sanitizedEvidence(value: unknown, textLength: number): ModelExtraction['responsibilityEvidence'] {
  if (!Array.isArray(value)) return [];
  const out: ModelExtraction['responsibilityEvidence'] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { text, start, end, confidence } = item as Record<string, unknown>;
    if (typeof text !== 'string' || !text.trim()) continue;
    if (typeof start !== 'number' || typeof end !== 'number') continue;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > textLength) continue;
    out.push({ text: text.trim(), start, end, confidence: typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? confidence : 0.8 });
  }
  return out;
}

function sanitizedGroups(value: unknown, textLength: number): RequirementGroup[] {
  if (!Array.isArray(value)) return [];
  const out: RequirementGroup[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const g = item as Record<string, unknown>;
    const allOf = strings(g.allOf);
    const anyOf = strings(g.anyOf);
    if (!allOf.length && !anyOf.length) continue;
    const start = typeof g.start === 'number' && Number.isInteger(g.start) && g.start >= 0 ? g.start : 0;
    const end = typeof g.end === 'number' && Number.isInteger(g.end) && g.end >= start && g.end <= textLength ? g.end : Math.min(textLength, start);
    out.push({
      allOf, anyOf, required: g.required !== false,
      confidence: typeof g.confidence === 'number' && g.confidence >= 0 && g.confidence <= 1 ? g.confidence : 0.7,
      evidence: typeof g.evidence === 'string' && g.evidence.trim() ? g.evidence.trim() : [...allOf, ...anyOf].join(', '),
      start, end,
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
    const requiredSkills = strings(body.requiredSkills);
    const preferredSkills = strings(body.preferredSkills);
    const responsibilities = strings(body.responsibilities);
    if (!requiredSkills.length && !preferredSkills.length && !responsibilities.length) return null;
    return {
      requiredSkills,
      preferredSkills,
      responsibilities,
      responsibilityEvidence: sanitizedEvidence(body.responsibilityEvidence, text.length),
      requirementGroups: sanitizedGroups(body.requirementGroups, text.length),
      yearsExperience: typeof body.yearsExperience === 'number' && body.yearsExperience > 0 ? body.yearsExperience : null,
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
  const responsibilityTexts = [...new Set([...model.responsibilities, ...base.responsibilities].map(s => s.trim()).filter(Boolean))];
  const evidenceByText = new Map<string, NonNullable<ParsedJobDescription['responsibilityEvidence']>[number]>();
  for (const item of [...(base.responsibilityEvidence ?? []), ...model.responsibilityEvidence]) {
    const key = item.text.trim().toLowerCase();
    if (key && !evidenceByText.has(key)) evidenceByText.set(key, item);
  }
  const groupKeys = new Set<string>();
  const requirementGroups: RequirementGroup[] = [];
  for (const group of [...model.requirementGroups, ...(base.requirementGroups ?? [])]) {
    const key = `${group.required ? 'r' : 'p'}:${[...group.allOf.map(skillKey), ...group.anyOf.map(skillKey)].sort().join('|')}`;
    if (groupKeys.has(key)) continue;
    groupKeys.add(key);
    requirementGroups.push(group);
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
