import type { ResumeProfile } from '../parsing/resumeProfile.js';
import type { NormalizedJob } from '../../providers/jobs/JobProvider.js';
import { normalizeSkill } from '../parsing/skillNormalizer.js';
import { extractSkills } from '../parsing/skillExtractor.js';
import { professionalEvidence } from '../matching/evidenceBuilder.js';
import { responsibilityMatches as compareResponsibilities, responsibilityPoints, type ResponsibilityMatch } from '../matching/responsibilityEvidence.js';
import { parseJd } from '../jd/jdParser.js';
import { matchJd } from '../jd/matcher.js';
import { validateVectors } from '../../providers/embeddings/validateVectors.js';
import { MockEmbeddingProvider } from '../../providers/embeddings/MockEmbeddingProvider.js';
import { AwsSageMakerEmbeddingProvider } from '../../providers/embeddings/AwsSageMakerEmbeddingProvider.js';
import { getLocalEmbeddingProvider } from '../../providers/embeddings/LocalEmbeddingProvider.js';
import { embedCached } from '../../providers/embeddings/embeddingCache.js';
import type { EmbeddingProvider } from '../../providers/embeddings/EmbeddingProvider.js';
import pool from '../../config/database.js';
import { env } from '../../config/env.js';
import { detectSeniority, normalizeSeniority, seniorityPenalty } from './seniority.js';
import { inferCountry, normalizePlace } from './geography.js';
import { roleArea, profileRoleAreas } from './roleDiscovery.js';

export const VERSION = '5.6.0';

export function roleFamily(title: string): 'software' | 'data' | 'other' {
  if (/\b(?:data|analytics|machine learning|ml|ai|artificial intelligence|deep learning|nlp|cv|computer vision|bi|business intelligence|statistician|quantitative)\b/i.test(title)) return 'data';
  if (/\b(?:software|developer|frontend|front.end|backend|back.end|full.stack|web|react|javascript|typescript|swe|sde|programmer|devops|platform|cloud|sre|systems|infrastructure|qa|test|security|engineer|architect)\b/i.test(title)) return 'software';
  return 'other';
}

/**
 * Ranking — compose fit score: Required skill 30 + Responsibility semantic 25 + Role/title 15 + Seniority 15 + Domain/education 10 + Location 5 =100
 * Without ATS/salary/freshness.
 * Embedding: SageMaker (aws) or Local when EMBEDDING_PROVIDER set; Mock ONLY as fallback — never default.
 */

export function getRankingEmbeddingProvider(): EmbeddingProvider & { modelId?: string; modelRevision?: string | null } {
  const p = (env.EMBEDDING_PROVIDER || 'auto').toLowerCase();
  if (p === 'local' || process.env.USE_LOCAL_EMBEDDINGS === 'true') return getLocalEmbeddingProvider();
  // Do NOT default to mock silently — let Aws provider handle hasAwsCreds check and fallback with proper warning.
  // If no AWS creds, Aws provider will fallback to mock internally and log once, instead of ranking silently mocking.
  if (p === 'mock') return new MockEmbeddingProvider();
  return new AwsSageMakerEmbeddingProvider();
}

export function dutyRankingAdjustment(matches: readonly ResponsibilityMatch[]): number {
  if (!matches.length) return 10;
  return matches.some(match => match.supported || match.partial) ? 0 : 8;
}

export type RankBreakdown = {
  requiredSkill: number; // 0-30
  responsibilitySemantic: number; // 0-25
  roleTitle: number; // 0-15
  seniority: number; // 0-15
  domainEducation: number; // 0-10
  location: number; // 0-5
};

export type RankResult = {
  fitScore: number;
  breakdown: RankBreakdown;
  evidence: string[];
  matchedSkills?: string[];
  missingSkills?: string[];
  confidence?: string;
  scoreDetails?: { dutyRankingAdjustment: number; relevanceScore: number; seniorityPenalty: number; candidateSeniority: string | null; jobSeniority: string | null; semanticStatus: 'embedded' | 'keyword-only'; responsibilityMatches: ResponsibilityMatch[]; scoreCap: number | null; scoreCapReasons: string[]; skillEvidence: Array<{skill:string;source:'demonstrated'|'declared'|'unverified'}>; components: Array<{key:string;label:string;points:number;maxPoints:number;reason:string}> };
};

function normalizeSkillSet(skills: string[]): Set<string> {
  const set = new Set<string>();
  for (const s of skills) {
    const norm = normalizeSkill(s).toLowerCase();
    set.add(norm);
    if (norm === 'c/c++' || norm === 'c and c++') {
      set.add('c');
      set.add('c++');
    }
    if (norm === 'c++') {
      set.add('c');
    }
    if (norm.includes('rest') || norm.includes('api design') || norm.includes('apis')) {
      set.add('rest');
      set.add('api design');
    }
  }
  return set;
}

// Major Indian metros/states — Jooble returns city names ("Delhi") while users
// filter by country ("India"). Without this, Delhi-vs-India scores 0.
function locationScore(prefLocs: string[], jobLocation: string | null, workMode?: string | null): { points: number; note: string } {
  if (!prefLocs.length || !jobLocation) return { points: 3, note: '' };
  if (workMode && workMode.toLowerCase() === 'remote') return { points: 3, note: 'Remote role — geographic eligibility not verified' };
  const jl = jobLocation.toLowerCase();
  if (/\bremote\b/.test(jl)) return { points: 3, note: 'Remote — residency eligibility not verified' };
  const direct = prefLocs.some((pl) => jl.includes(pl) || pl.includes(jl));
  if (direct) return { points: 5, note: `Location match ${jobLocation}` };
  // Country containment: pref "india" + job in an Indian city
  const jobCountry = inferCountry(jobLocation);
  if (jobCountry && prefLocs.some(p => inferCountry(p) === jobCountry)) return { points: 5, note: `Location match ${jobLocation}` };
  return { points: 0, note: `Location mismatch ${jobLocation}` };
}

function cosine(a: number[], b: number[]): number {
  return MockEmbeddingProvider.cosine(a, b);
}

/**
 * Map raw cosine ([-1,1]) to [0,1] with discrimination.
 * Normalized sentence embeddings cluster ~0.4-0.8 even for unrelated texts,
 * so the naive (c+1)/2 maps everything to 0.7-0.9 and all jobs score alike.
 * This stretches the realistic band [0.35, 0.95] to [0,1].
 */
function to01(rawCosine: number): number {
  if (rawCosine <= 0.25) return 0;
  if (rawCosine <= 0.50) return (rawCosine - 0.25) / 0.25 * 0.40;
  return Math.min(1, 0.40 + (rawCosine - 0.50) / 0.40 * 0.60);
}

/** Chip/label form: drop "(computer programming)" parentheticals and kebab-case, then canonicalize. */
export function displaySkillLabel(raw: string): string {
  const direct = normalizeSkill(raw);
  if (direct !== raw) return direct;
  const cleaned = raw.replace(/\s*\([^)]*\)/g, ' ').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const normalized = normalizeSkill(cleaned);
  if (normalized !== cleaned) return normalized;
  return cleaned.toLowerCase() === cleaned
    ? cleaned.replace(/\b[a-z]/g, (c) => c.toUpperCase())
    : cleaned;
}

/**
 * Detect job seniority from title + snippet.
 * Handles: senior/junior words, Sr./Jr. abbreviations, roman numerals
 * (Software Engineer II = mid, III/IV = senior), L3-L6 levels, and
 * "N+ years" requirements as a fallback signal.
 */
export function detectJobSeniority(title: string, description?: string | null): string | null {
  return detectSeniority(title, description);
}

type RankOptions = { preferences?: { locations?: string[] | null; targetRoles?: string[] | null; emphasizedSkills?: string[] | null }; ownerId?: string; embeddingProvider?: EmbeddingProvider & { modelId?: string; modelRevision?: string | null } };

/** Single-item compatibility path delegates to the same scorer used by runs. */
export async function rankJob(profile: ResumeProfile, job: NormalizedJob, opts?: RankOptions): Promise<RankResult> {
  return (await rankJobsBatch(profile, [job], opts))[0];
}

export function rankJobsSync(
  profile: ResumeProfile,
  jobs: NormalizedJob[],
  opts?: RankOptions,
): Promise<RankResult[]> {
  return rankJobsBatch(profile, jobs, opts);
}

/**
 * Batch ranking — ONE provider instance, ONE embed call for all unique texts.
 * The old path called provider.embed per job (×2 for title fallback) and fanned
 * out ~100 concurrent InvokeEndpoints at a Serverless endpoint with
 * MaxConcurrency=1 → mass throttling ("UnknownError") → everything mock.
 * Batching turns N jobs into ceil(uniqueTexts/32) sequential invokes.
 */
export async function rankJobsBatch(
  profile: ResumeProfile,
  jobs: NormalizedJob[],
  opts?: RankOptions,
): Promise<(RankResult & { embeddingModelId: string; usedMock: boolean })[]> {
  // Resume side mirrors jd-match: skills line + experience chunks, best-match wins.
  // A single short summary vector is too noisy (ranks "Java SWE II" above a
  // matching junior JD); max-over-chunks discriminates correctly.
  if (!jobs.length) return [];
  const resumeChunks = professionalEvidence({ ...profile, skills: [] }, false);
  const profileRoles = [...new Set([
    ...profile.experience.map(e => e.title).filter((t): t is string => Boolean(t)),
    ...((profile as any).projects ?? []).map((p: any) => p.title).filter((t: any): t is string => Boolean(t)),
    (profile as any).title ? String((profile as any).title) : null,
  ].filter((t): t is string => Boolean(t)))];

  const experienceSkills = extractSkills([
    ...resumeChunks,
    ...profile.experience.map(e => `${e.title || ''} ${e.description || ''}`),
    ...((profile as any).projects ?? []).map((p: any) => `${p.title || ''} ${p.description || ''}`),
  ].join('\n'));

  const rawCandidateSkills = [
    ...(profile.skills ?? []),
    ...(profile.skillsNormalized ?? []),
    ...((profile as any).declaredSkills ?? []),
    ...((profile as any).demonstratedSkills ?? []),
    ...experienceSkills,
  ].map((s) => s.trim()).filter(Boolean);

  const candidateSkills = [...new Set([
    ...rawCandidateSkills,
    ...rawCandidateSkills.flatMap(s => {
      const lower = s.toLowerCase();
      const extra: string[] = [];
      if (lower === 'c/c++' || lower === 'c and c++') extra.push('C', 'C++');
      if (lower.includes('rest') || lower.includes('api design')) extra.push('REST', 'API Design');
      return extra;
    }),
  ])];

  const perJobTexts = jobs.map((job) => {
    const jobText = `${job.title} ${job.description ?? ''}`;
    const parsed = parseJd(`Job title: ${job.title}\n${job.description ?? ''}`);
    // Responsibilities stay UNCAPPED for scoring (regression test guards this);
    // embed volume is bounded by the round-robin MAX_JOB_TEXTS cap below.
    const responsibilities = parsed.responsibilities;
    // Skills are capped: extractSkills over a full JD yields dozens of tokens,
    // but required/preferred/provider skills (ordered first) carry the signal.
    const jobSkills = [...new Set([
      ...(parsed.requiredSkills ?? []),
      ...(parsed.preferredSkills ?? []),
      ...(job.providerSkills ?? []),
      ...extractSkills(jobText.toLowerCase()),
    ].map((s) => s.trim()).filter(Boolean))].slice(0, 20);

    return {
      title: job.title,
      responsibilities,
      jobSkills,
      parsed,
    };
  });

  // Unique texts for a single embed call: embed all candidate evidence & job criteria
  const resumeGroup = [...new Set([
    ...resumeChunks,
    ...profileRoles,
  ].filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).map((t) => t.trim()))];

  const jobGroupLists = perJobTexts.map((entry) => [...new Set([
    entry.title,
    ...entry.responsibilities,
  ].filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).map((t) => t.trim()))]);
  // Global safety valve: a 300-job run would otherwise fan out ~6000 vectors
  // (~190 sequential SageMaker invokes). Round-robin across jobs until the cap
  // so every job keeps its title and highest-priority texts instead of the
  // last jobs losing all semantic signal to flatMap ordering.
  const MAX_JOB_TEXTS = 2400;
  const jobGroup: string[] = [];
  {
    const seen = new Set<string>();
    const cursors = jobGroupLists.map(() => 0);
    const active = jobGroupLists.map((_, i) => i);
    while (active.length && jobGroup.length < MAX_JOB_TEXTS) {
      for (let a = active.length - 1; a >= 0; a--) {
        const i = active[a];
        const cursor = cursors[i];
        if (cursor >= jobGroupLists[i].length) { active.splice(a, 1); continue; }
        const text = jobGroupLists[i][cursor];
        cursors[i] = cursor + 1;
        if (!seen.has(text)) { seen.add(text); jobGroup.push(text); }
        if (jobGroup.length >= MAX_JOB_TEXTS) break;
      }
    }
  }

  const uniq = [...new Set([
    ...resumeGroup,
    ...jobGroup,
  ].filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).map((t) => t.trim()))];

  const primary = opts?.embeddingProvider ?? getRankingEmbeddingProvider();
  const providers = [primary];
  if (!opts?.embeddingProvider && primary instanceof AwsSageMakerEmbeddingProvider &&
      process.env.LOCAL_EMBEDDING_FALLBACK === 'true') {
    providers.push(getLocalEmbeddingProvider());
  }
  const t0 = Date.now();
  let vec = new Map<string, number[]>();
  let modelId = 'unavailable';
  let usedMock = false;
  for (const provider of uniq.length ? providers : []) {
    const providerName = provider.constructor.name;
    try {
       const identity = 'modelRevision' in provider && typeof provider.modelRevision === 'string' && provider.modelRevision
         ? { modelId: String(provider.modelId), modelRevision: provider.modelRevision } : null;
       // Without an authenticated owner, never persist or read private resume vectors.
       const resp = opts?.ownerId && !opts.embeddingProvider ? await embedCached(pool, provider, [
         { purpose: 'resume', ownerId: opts.ownerId, texts: resumeGroup },
         { purpose: 'job', texts: jobGroup },
       ], identity) : null;
       const direct = resp ? null : await provider.embed({ texts: uniq, purpose: 'job' });
       const embedded = resp ? new Map<string, number[]>([
         ...resumeGroup.map((text, i) => [text, resp.groups[0][i]] as const),
         ...jobGroup.map((text, i) => [text, resp.groups[1][i]] as const),
       ]) : null;
       const result = direct ?? { vectors: uniq.map(text => embedded!.get(text)!), modelId: resp!.modelId, dimension: resp!.dimension };
       modelId = result.modelId;
      usedMock = /mock|hash/i.test(modelId) || provider instanceof MockEmbeddingProvider;
       validateVectors(result.vectors, uniq.length, result.dimension);
       if (usedMock && provider === primary && providers.length > 1) { modelId = 'unavailable'; continue; }
       if (!usedMock) uniq.forEach((t, i) => vec.set(t, result.vectors[i]));
      console.log(`[ranking] batch embed provider=${providerName} model=${modelId}${usedMock ? ' (mock fallback)' : ''} jobs=${jobs.length} texts=${uniq.length} ms=${Date.now() - t0}`);
      break;
    } catch (e: any) {
      console.warn(`[ranking] batch embed failed provider=${providerName}: ${e?.name || ''} ${e?.message || e}`);
      vec.clear();
      modelId = 'unavailable';
    }
  }

  const pairCosine = (a: string, b: string): number | null => {
    const va = vec.get(a.trim());
    const vb = vec.get(b.trim());
    if (!va || !vb) return null;
    return Math.max(-1, Math.min(1, cosine(va, vb)));
  };
  const pairScore = (a: string, b: string) => to01(pairCosine(a, b) ?? 0);

  return jobs.map((job, idx) => {
    const evidence: string[] = [];
    let evidenceStart = 0;
    const categoryReason = (fallback: string) => {
      const reason = evidence.slice(evidenceStart).join(' ');
      evidenceStart = evidence.length;
      return reason || fallback;
    };
    const { jobSkills, parsed } = perJobTexts[idx];

    let requiredSkillScore = 0;
    let matchedSkills: string[];
    let missingSkills: string[];
    const demonstrated = normalizeSkillSet([...(profile.demonstratedSkills ?? []), ...experienceSkills]);
    const declared = normalizeSkillSet([...(profile.declaredSkills ?? profile.skills), ...candidateSkills]);
    const structured = parsed.requirementGroups?.some(group => group.required && group.confidence >= .7);
    if (structured) {
      const skills = [...new Set(candidateSkills)];
      const match = matchJd({ ...profile, skills, skillsNormalized: skills.map(normalizeSkill) }, parsed);
      requiredSkillScore = Math.round(match.requiredCoverage * (job.descriptionQuality === 'full' ? 30 : 18));
      matchedSkills = [...match.matchedRequired, ...match.matchedPreferred];
      missingSkills = match.missingRequired;
      const groups = match.requiredGroups ?? [];
      const matchedGroups = groups.filter(group => group.present).length;
      evidence.push(`Required skill groups ${matchedGroups}/${groups.length} matched; alternatives are grouped`);
    } else {
      matchedSkills = jobSkills.filter(skill => declared.has(normalizeSkill(skill).toLowerCase()));
      missingSkills = [];
      const ceiling = jobSkills.length > 2 ? 18 : 15;
      requiredSkillScore = jobSkills.length ? Math.round(matchedSkills.length / jobSkills.length * ceiling) : 0;
      evidence.push(jobSkills.length
        ? `Listed skill signals ${matchedSkills.length}/${jobSkills.length} matched; required skills unverified`
        : 'Requirements unavailable; no skill points inferred');
    }
    const displayedMatches = new Set(matchedSkills.map(displaySkillLabel));
    const skillEvidence: NonNullable<RankResult['scoreDetails']>['skillEvidence'] = [...new Set(
      [...matchedSkills, ...missingSkills, ...(structured ? [] : jobSkills)].map(displaySkillLabel)
    )].map(skill => {
      const norm = normalizeSkill(skill).toLowerCase();
      return { skill, source: !displayedMatches.has(skill) ? 'unverified' : demonstrated.has(norm) ? 'demonstrated' : 'declared' };
    });
    const skillReason = categoryReason('No requirement evidence');

    const responsibilityMatches = compareResponsibilities(perJobTexts[idx].responsibilities, resumeChunks, pairCosine);
    const responsibilitySemantic = responsibilityPoints(responsibilityMatches);
    const supported = responsibilityMatches.filter(match => match.supported).length;
    const partial = responsibilityMatches.filter(match => match.partial).length;
    evidence.push(responsibilityMatches.length
      ? `Responsibility evidence ${supported}/${responsibilityMatches.length} supported${partial ? `, ${partial} partial` : ''}`
      : 'No explicit responsibilities available to verify');
    const responsibilityReason = categoryReason('No responsibility evidence');

    // 3) Role/title 15 — Semantic alignment between demonstrated roles & job title
    let roleTitle = 0;
    {
      const target = opts?.preferences?.targetRoles ?? [];
      const jobTitleSafe = job.title || '';
      const titleLower = jobTitleSafe.toLowerCase();

      const isDirectMatch = profileRoles.some(r => {
        if (!r || typeof r !== 'string') return false;
        const rL = r.toLowerCase();
        const words = rL.split(/\W+/).filter(w => w.length > 3);
        return Boolean(titleLower) && (titleLower.includes(rL) || rL.includes(titleLower)
          || (words.length > 0 && words.every(word => titleLower.includes(word))));
      });

      let maxRoleSim = 0;
      if (vec.size && profileRoles.length) {
        for (const pr of profileRoles) {
          const s = pairScore(pr, jobTitleSafe);
          if (s > maxRoleSim) maxRoleSim = s;
        }
      }

      if (profileRoles.length === 0) {
        roleTitle = 0;
      } else if (isDirectMatch) {
        roleTitle = 15;
      } else if (maxRoleSim >= 0.60) {
        roleTitle = 15;
      } else if (maxRoleSim >= 0.45) {
        roleTitle = Math.max(12, Math.round(maxRoleSim * 15));
      } else if (maxRoleSim >= 0.30) {
        roleTitle = Math.max(8, Math.round(maxRoleSim * 15));
      } else if (maxRoleSim >= 0.15) {
        roleTitle = Math.round(maxRoleSim * 15);
      } else {
        const actual = roleArea(jobTitleSafe);
        const areas = profileRoleAreas(profile);
        const desired = target.map(roleArea);
        const compatible = areas.has(actual) || (actual === 'generic' && areas.size > 0);
        const targeted = !desired.length || desired.includes(actual) || desired.includes('generic') || (desired.includes('fullstack') && ['backend', 'frontend'].includes(actual));
        roleTitle = !compatible || !targeted ? 0 : actual === 'generic' ? 9 : 15;
      }

      const unsupportedSpecialization = extractSkills(jobTitleSafe).filter(skill => !demonstrated.has(normalizeSkill(skill).toLowerCase()));
      if (unsupportedSpecialization.length && roleTitle > 10) {
        roleTitle = 10;
        evidence.push(`Role specialization unverified: ${unsupportedSpecialization.join(', ')}`);
      }
      const roleLabel = roleArea(jobTitleSafe);
      evidence.push(`Role ${roleLabel}: ${roleTitle ? `supported by candidate profile${maxRoleSim >= 0.30 ? ` (${Math.round(maxRoleSim * 100)}% semantic alignment)` : ''}` : 'specialization not demonstrated or outside target roles'}`);
    }

    const roleReason = categoryReason('No role alignment');

    // 4) Seniority 15
    let seniority = 0;
    const jobSen: string | null = detectJobSeniority(job.title, job.description);
    const profileSen = normalizeSeniority(profile.seniority);
    const isExperiencedCandidate = ['senior', 'principal', 'mid'].includes(profileSen ?? '') ||
      (typeof profile.totalExperienceYears === 'number' && profile.totalExperienceYears >= 2) ||
      (typeof (profile as any).employmentYears === 'number' && (profile as any).employmentYears >= 2);
    {
      const seniorityOrder = ['intern', 'entry', 'mid', 'senior', 'principal'];
      const expectedYears = parsed.minYears ?? null;
      const recordedYears = /\b(?:industry|professional|full[- ]?time)\b/i.test(job.description ?? '')
        ? profile.employmentYears ?? (profile.internshipYears != null ? 0 : null)
        : profile.totalExperienceYears ?? null;
      if (expectedYears !== null && (recordedYears === null || recordedYears < expectedYears)) {
        evidence.push(recordedYears === null
          ? `Listing asks for ${expectedYears}+ years; relevant experience duration unverified`
          : `Listing asks for ${expectedYears}+ years; résumé shows ${recordedYears}`);
      } else if (!profileSen || !jobSen) {
        // When job seniority is unspecified (e.g. general "Full Stack Developer"):
        // Award moderate fit points (8/15) rather than 0
        seniority = !profileSen ? 0 : 8;
        evidence.push(!profileSen
          ? 'Candidate level unknown — no seniority points awarded'
          : 'Level: general role without explicit seniority requirement — moderate fit assumed');
      } else if (profileSen === jobSen) {
        seniority = 15;
        evidence.push(`Level ${profileSen} matches job seniority (${jobSen})`);
      } else {
        const candIdx = seniorityOrder.indexOf(profileSen);
        const jobIdx = seniorityOrder.indexOf(jobSen);
        const diff = candIdx - jobIdx;
        if (diff > 0) {
          // Candidate is more senior than job (overqualified)
          if (jobSen === 'intern') {
            seniority = 0;
            evidence.push(`Seniority mismatch: experienced ${profileSen} candidate for an internship role (0/15 pts)`);
          } else if (diff === 1) {
            seniority = profileSen === 'principal' ? 12 : 11;
            evidence.push(`Level ${profileSen} slightly exceeds ${jobSen} (${seniority}/15 pts)`);
          } else if (diff === 2) {
            seniority = 4;
            evidence.push(`Level ${profileSen} significantly exceeds ${jobSen} (-11 pts)`);
          } else {
            seniority = 0;
            evidence.push(`Level ${profileSen} severely exceeds ${jobSen} (0/15 pts)`);
          }
        } else {
          // Candidate is less senior than job (underqualified, diff < 0)
          const absDiff = Math.abs(diff);
          seniority = absDiff === 1 ? 8 : absDiff === 2 ? 3 : 0;
          evidence.push(`Level penalty: ${15 - seniority} pts — your ${profileSen} vs job ${jobSen} (diff ${absDiff})`);
        }
      }
    }

    const seniorityReason = categoryReason('Unknown seniority');

    // 5) Domain/education 10 — Semantic ML similarity with deterministic fallback
    let domainEducation = 0;
    {
      const degreeClause = (job.description ?? '').split(/[\n;!?]+/).find(line =>
        /\b(?:degree|bachelor|master(?:'s)? degree|doctorate|ph\.?d|b\.?tech|b\.?e|bca|mca)\b/i.test(line) &&
        !/\b(?:no (?:formal )?degree|degree (?:is )?not required|without a degree)\b/i.test(line));
      if (degreeClause) {
        const level = (text: string) =>
          /\b(?:doctorate|ph\.?d|d\.?phil)\b/i.test(text) ? 3
          : /\b(?:master|m\.?s\.?|m\.?sc|m\.?tech|mba|mca)\b/i.test(text) ? 2
          : /\b(?:bachelor|b\.?s\.?|b\.?sc|b\.?tech|bca)\b/i.test(text) ? 1 : 0;
        const minimum = /\b(?:bachelor|b\.?tech|bca|b\.?e)\b/i.test(degreeClause) ? 1 : level(degreeClause) || 1;
        const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const fields = normalize(degreeClause.match(/\b(?:in|of)\s+(.+)/i)?.[1] ?? '');
        const matching = profile.education.filter(entry => {
          const field = normalize(entry.field ?? '').replace(/^(computer science) engineering$/, '$1');
          return level(entry.degree ?? '') >= minimum &&
            (!fields || (field.length >= 2 && ` ${fields} `.includes(` ${field} `)));
        });
        if (matching.some(entry => entry.completed === true)) {
          domainEducation = 10;
          evidence.push('Verified completed education meets stated degree and field');
        } else if (matching.length && /\b(?:pursuing|in progress|current students?)\b/i.test(degreeClause)) {
          domainEducation = 10;
          evidence.push('The listing accepts a degree in progress in the stated field');
        } else if (matching.length) {
          domainEducation = 5;
          evidence.push('Degree and field match; completion unverified');
        } else {
          evidence.push('Required degree or field not evidenced');
        }
      } else {
        evidence.push(job.descriptionQuality === 'full' ? 'No explicit degree requirement found in the posting' : 'Degree requirement unverified in the available excerpt');
      }
    }

    const educationReason = categoryReason('No education requirement');

    // 6) Location 5
    let location = 0;
    {
      const prefLocs = (opts?.preferences?.locations?.map((s) => s.toLowerCase()) ?? []).filter(Boolean);
      const effectiveLocs = prefLocs.length ? prefLocs : ['india'];
      if (!job.location) {
        location = 0;
        evidence.push('Location eligibility unknown; no compatibility points');
      } else {
        const { points, note } = locationScore(effectiveLocs, job.location, job.workMode);
        location = points;
        if (note) evidence.push(note);
      }
    }

    const locationReason = categoryReason('No location preference or location evidence');
    const breakdown: RankBreakdown = {
      requiredSkill: requiredSkillScore,
      responsibilitySemantic,
      roleTitle,
      seniority,
      domainEducation,
      location,
    };
    const relevanceScore = Object.values(breakdown).reduce((s, v) => s + v, 0);
    const penalty = seniorityPenalty(profileSen, jobSen);
     let fitScore = Math.max(0, Math.min(100, relevanceScore - penalty));
      const scoreCapReasons: string[] = [];
     let scoreCap = (profileSen === 'entry' || profileSen === 'intern') && (jobSen === 'senior' || jobSen === 'principal') ? (jobSen === 'principal' ? 25 : 35) : null;
     if (scoreCap !== null) { fitScore = Math.min(fitScore, scoreCap); scoreCapReasons.push(`${jobSen === 'principal' ? 'Principal' : 'Senior'} role exceeds entry-level profile`); }

     if (jobSen === 'intern' && isExperiencedCandidate) {
       const internCap = profileSen === 'principal' ? 25 : profileSen === 'senior' ? 35 : 40;
       scoreCap = scoreCap !== null ? Math.min(scoreCap, internCap) : internCap;
       fitScore = Math.min(fitScore, scoreCap);
       scoreCapReasons.push(`Internship role is severely misaligned for experienced candidate (${profileSen ?? '2+ yrs experience'}); capped at ${internCap}`);
     }
     if (penalty) evidence.push(`Seniority mismatch: -${penalty} points (${profileSen} → ${jobSen}); eligibility assessed separately`);
    const thin = !job.description || job.description.length < 120 || !resumeChunks.length;
     if (thin) { scoreCap=Math.min(scoreCap??100,55);fitScore = Math.min(fitScore, scoreCap); scoreCapReasons.push('Thin job or profile evidence caps score at 55'); }
     matchedSkills=[...new Set(matchedSkills.map(displaySkillLabel))];missingSkills=[...new Set(missingSkills.map(displaySkillLabel))];
     const components = [
       {key:'requiredSkill',label:'Required skills',points:requiredSkillScore,maxPoints:30,reason:skillReason},
       {key:'responsibilitySemantic',label:'Responsibilities',points:responsibilitySemantic,maxPoints:25,reason:responsibilityReason},
       {key:'roleTitle',label:'Role alignment',points:roleTitle,maxPoints:15,reason:roleReason},
       {key:'seniority',label:'Seniority',points:seniority,maxPoints:15,reason:seniorityReason},
       {key:'domainEducation',label:'Education',points:domainEducation,maxPoints:10,reason:educationReason},
       {key:'location',label:'Location',points:location,maxPoints:5,reason:locationReason},
     ];
    return {
      fitScore,
      breakdown,
      evidence,
      embeddingModelId: modelId,
      usedMock,
      matchedSkills,
       missingSkills,
        confidence: !thin && vec.size && job.descriptionQuality === 'full' && responsibilityMatches.length ? 'Medium' : 'Low',
          scoreDetails: { dutyRankingAdjustment: dutyRankingAdjustment(responsibilityMatches), relevanceScore, seniorityPenalty: penalty, candidateSeniority: profileSen, jobSeniority: jobSen, semanticStatus: vec.size ? 'embedded' : 'keyword-only', responsibilityMatches, scoreCap, scoreCapReasons, skillEvidence, components },
    };
  });
}

export default rankJob;
