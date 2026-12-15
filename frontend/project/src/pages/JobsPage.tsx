/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, type MouseEvent, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { getApiErrorMessage } from '../lib/api';
import { displayValue, safeText } from '../lib/display';
import { buildMatchReport } from '../lib/matchReport';
import { Tag, Eyebrow } from '../components/UI';
import ResumeTailorStudio from '../features/tailor/ResumeTailorStudio';
import { fetchJobSuggestions, type TailorSuggestion } from '../lib/tailorApi';
import './jobs.css';
import {
  ArrowUpRight,
  Briefcase,
  Check,
  ChevronRight,
  AlertCircle,
  Filter,
  Loader2,
  MapPin,
  RefreshCw,
  Search,
  Target,
  X,
  Copy,
  Sparkles,
  Plus,
  ChevronDown,
} from 'lucide-react';

type BreakdownItem = { label: string; value: number };
type ScoreDetails = {
  dutyRankingAdjustment?: number;
  unverifiedPoints?: number;
  evidenceScore?: number;
  relevanceScore?: number;
  seniorityPenalty?: number;
  candidateSeniority?: string | null;
  jobSeniority?: string | null;
  semanticStatus?: 'embedded' | 'keyword-only';
  scoreCap?: number | null;
  scoreCapReasons?: string[];
  skillEvidence?: Array<{ skill: string; source: 'demonstrated' | 'declared' | 'unverified' }>;
  responsibilityMatches?: Array<{ responsibility: string; evidence: string | null; similarity?: number; rawCosine?: number; supported?: boolean; partial?: boolean }>;
  components?: Array<{ key?: string; label?: string; points?: number; maxPoints?: number; reason?: string; unverified?: boolean }>;
};

type Job = {
  id?: string | number;
  jobId?: string | number;
  title: string;
  company?: string;
  location?: string;
  snippet?: string;
  description?: string;
  descriptionQuality?: 'full' | 'snippet' | 'unknown';
  source?: string;
  salary?: unknown;
  type?: string;
  link?: string;
  url?: string;
  updated?: string;
  matchScore?: number;
  matchLevel?: string;
  fitScore?: number;
  confidence?: string;
  semanticSimilarity?: number;
  jobLevel?: string;
  breakdown?: BreakdownItem[];
  recommendationReasons?: string[];
  matchedSkills?: string[];
  missingSkills?: string[];
  evidence?: string[];
  eligibility?: { status: string; reasons?: string[] };
  workMode?: string;
  postedAt?: string;
  scoreDetails?: ScoreDetails | null;
  availability?: { status: 'open' | 'closed' | 'unknown'; checkedAt?: string | null; reason?: string; source?: string };
  updatedAt?: string; firstSeenAt?: string; lastFetchedAt?: string; dateSource?: string; foundByTitles?: string[];
};

type Resume = { id: string; fileName?: string; file_name?: string };
type SavedPreferences = {
  target_roles?: string[]; targetRoles?: string[]; locations?: string[];
  work_modes?: string[]; workModes?: string[];
};
type RawRecommendation = Partial<Job> & {
  job_id?: string | number; jobTitle?: string; job_title?: string;
  companyName?: string; company_name?: string; fit_score?: number;
  relevanceScore?: number; breakdown_json?: Record<string, number>;
  matched_skills?: string[]; skillMatches?: string[];
  missing_skills?: string[]; skillGaps?: string[];
  matchEvidence?: string[]; work_mode?: string; posted_at?: string;
  reasons?: string[];
  breakdown?: BreakdownItem[] | Record<string, number>;
  scoreDetails?: ScoreDetails | null;
};
type RecommendationResponse = {
  recommendations?: RawRecommendation[]; results?: RawRecommendation[];
  runId?: string; nextOffset?: number | null; returnedCount?: number; total?: number;
  status?: string; errorCode?: string | null; error_code?: string | null;
  cached?: boolean; alreadyRunning?: boolean;
  sources?: Array<{ provider?: unknown; status?: unknown; cacheHit?: unknown; fetchedCount?: unknown; fallbackReason?: unknown; errorCode?: unknown; location?: unknown; page?: unknown }>;
  rejectedReasons?: Record<string, number>;
  roleDiscovery?: any; queries?: any[]; timings?: any;
};

// Backend run error_code -> user-facing copy (run payloads may contain resume
// content, so the API deliberately returns only the code).
const RECOMMENDATION_FAILURE_MESSAGES: Record<string, string> = {
  ALL_PROVIDERS_FAILED: 'All job providers were unavailable or out of quota for today. Try again later — cached results stay available.',
  RESUME_REMOVED: 'That resume was deleted while ranking. Pick another resume and search again.',
  RESUME_NOT_FOUND: 'That resume no longer exists. Refresh the page and pick another one.',
  PROFILE_UNAVAILABLE: 'We could not read that resume yet. Re-upload it and try again.',
  RUN_ABANDONED: 'The search was interrupted on the server. Try again — the next run starts from cached provider results.',
  RECOMMENDATION_FAILED: 'The match search failed while ranking jobs. Try refreshing — cached provider results make the next run much faster.',
};

function safeExternalUrl(value?: string) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function scoreOf(job: Job): number {
  const candidate = job.fitScore ?? job.matchScore ?? 0;
  const raw = typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : 0;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

// Backend category point ceilings (ranking.ts breakdown). Used to render
// value/max bars instead of mistaking small point values for fractions.
const BREAKDOWN_MAX: Record<string, number> = {
  requiredSkill: 30,
  responsibilitySemantic: 25,
  roleTitle: 15,
  seniority: 15,
  domainEducation: 10,
  location: 5,
};

function mapRecommendation(raw: RawRecommendation): Job {
  const breakdown = raw?.breakdown && !Array.isArray(raw.breakdown)
    ? Object.entries(raw.breakdown).filter((entry): entry is [string, number] => typeof entry[1] === 'number').map(([label, value]) => ({ label, value }))
    : raw?.breakdown;

  return {
    ...raw,
    id: raw.jobId ?? raw.job_id ?? raw.id,
    title: raw.title ?? raw.jobTitle ?? raw.job_title ?? 'Untitled role',
    company: raw.company ?? raw.companyName ?? raw.company_name,
    location: raw.location,
    snippet: raw.snippet ?? raw.description,
    link: raw.link ?? raw.url,
    fitScore: raw.fitScore ?? raw.fit_score ?? raw.matchScore ?? raw.relevanceScore,
    confidence: raw.confidence ?? raw.matchLevel,
     breakdown: breakdown ?? (raw.breakdown_json ? Object.entries(raw.breakdown_json).map(([label, value]) => ({ label, value: Number(value) })) : []),
    matchedSkills: raw.matchedSkills ?? raw.matched_skills ?? raw.skillMatches,
    missingSkills: raw.missingSkills ?? raw.missing_skills ?? raw.skillGaps,
    evidence: raw.evidence ?? raw.matchEvidence,
    eligibility: raw.eligibility,
    workMode: raw.workMode ?? raw.work_mode,
    postedAt: raw.postedAt ?? raw.posted_at,
    recommendationReasons: raw.recommendationReasons ?? raw.reasons,
    scoreDetails: raw.scoreDetails ?? null,
  };
}

function JobCard({ job, active, onSelect }: { job: Job; active: boolean; onSelect: (event: MouseEvent<HTMLButtonElement>) => void }) {
  const score = scoreOf(job);
  return (
    <button
      onClick={onSelect}
      aria-pressed={active}
      className={`job-card ${active ? 'job-card--active' : ''}`}
    >
      <div className="flex gap-3.5">
        <span className="company-mark" aria-hidden="true">{(displayValue(job.company) || '?').slice(0, 2).toUpperCase()}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
               <h3 className="truncate text-sm font-semibold text-white">{displayValue(job.title)}</h3>
               <p className="mt-0.5 truncate text-xs text-slate-500">{displayValue(job.company) || 'Company not listed'}</p>
            </div>
             <div className="fit-badge shrink-0 text-center" aria-label={`${score} percent role fit`}>
               <p>{score}%</p>
               <small>fit</small>
               {Boolean(job.scoreDetails?.unverifiedPoints) && job.scoreDetails?.evidenceScore != null && (
                 <small className="block text-slate-500">{job.scoreDetails.evidenceScore} supported</small>
               )}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[10px] text-slate-600">
             {job.location && <span className="flex items-center gap-1"><MapPin size={11} /> {displayValue(job.location)}</span>}
             {displayValue(job.jobLevel) && <span className="flex items-center gap-1"><Briefcase size={11} /> {displayValue(job.jobLevel)}</span>}
            {displayValue(job.confidence) && <span className="flex items-center gap-1"><Target size={11} /> {displayValue(job.confidence)} confidence</span>}
             {job.eligibility && <span>{job.eligibility.status === 'eligible' ? 'No confirmed barrier' : job.eligibility.status === 'uncertain' ? 'Qualifications unverified' : 'Eligibility barrier'}</span>}
               {job.availability && <span>{job.availability.status}</span>}
          </div>

           {!!job.matchedSkills?.length && (
            <div className="mt-3 flex flex-wrap gap-1.5">
               {job.matchedSkills.slice(0, 3).map((skill) => <Tag tone="blue" key={displayValue(skill)}>{displayValue(skill)}</Tag>)}
               {job.matchedSkills.length > 4 && <span className="rounded-full border border-white/[0.055] px-2 py-0.5 text-[9px] text-slate-600">+{job.matchedSkills.length - 4}</span>}
               {!!job.missingSkills?.length && <Tag>+{job.missingSkills.length} gap{job.missingSkills.length !== 1 ? 's' : ''}</Tag>}
            </div>
           )}
           <div className="job-card__foot">{displayValue(job.source) || 'Source unavailable'}{job.postedAt ? ` · ${new Date(job.postedAt).toLocaleDateString()}` : ''}</div>
        </div>
        <ChevronRight size={15} className="mt-3 shrink-0" />
      </div>
    </button>
  );
}

function JobDetail({
  job,
  runId,
  selectedResume,
  onRecheck,
  onReportClosed,
  checking,
}: {
  job: Job;
  runId?: string;
  selectedResume?: string;
  onRecheck?: () => void;
  onReportClosed?: () => void;
  checking?: boolean;
}) {
  const [showFullDesc, setShowFullDesc] = useState(false);
  const [isTailoring, setIsTailoring] = useState(false);
  const [inlineSuggestions, setInlineSuggestions] = useState<TailorSuggestion[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const score = scoreOf(job);
  const external = safeExternalUrl(job.link ?? job.url);
  const description = safeText(job.snippet ?? job.description);
  const reasons = job.recommendationReasons ?? [];
  const breakdown = job.breakdown ?? [];
  const jobId = String(job.id ?? job.jobId ?? '');

  useEffect(() => {
    if (!selectedResume || !jobId) {
      setInlineSuggestions([]);
      return;
    }
    let active = true;
    setLoadingSuggestions(true);
    fetchJobSuggestions(selectedResume, jobId, runId)
      .then((res) => {
        if (active && res?.suggestions) {
          setInlineSuggestions(res.suggestions);
        }
      })
      .catch((err) => {
        console.warn('[JobsPage] Could not pre-fetch suggestions:', err);
        if (active) setInlineSuggestions([]);
      })
      .finally(() => {
        if (active) setLoadingSuggestions(false);
      });
    return () => {
      active = false;
    };
  }, [selectedResume, jobId, runId]);

  return (
    <div className="job-detail space-y-5">
      <div className="job-detail__hero flex flex-col gap-5 border-b pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 gap-4">
           <span className="company-mark company-mark--large" aria-hidden="true">{(displayValue(job.company) || '?').slice(0,2).toUpperCase()}</span>
          <div className="min-w-0">
             <h2 className="text-xl font-semibold tracking-[-0.03em] text-white">{displayValue(job.title)}</h2>
             <p className="mt-1 text-sm text-slate-500">{displayValue(job.company) || 'Company not listed'}</p>
            <div className="mt-2 flex flex-wrap gap-2 text-[10px] text-slate-600">
               {job.location && <span className="jh-chip"><MapPin size={11} className="mr-1" />{displayValue(job.location)}</span>}
               {job.postedAt && <span className="jh-chip">Posted {new Date(job.postedAt).toLocaleDateString()}</span>}
              {displayValue(job.type) && <span className="jh-chip">{displayValue(job.type)}</span>}
              {displayValue(job.workMode) && <span className="jh-chip">{displayValue(job.workMode)}</span>}
              {displayValue(job.salary) && displayValue(job.salary) !== 'Not specified' && <span className="jh-chip break-words">{displayValue(job.salary)}</span>}
            </div>
          </div>
        </div>

         <div className="job-detail__score self-start text-center" aria-label={`${score} percent role fit`}>
           <p className="text-3xl font-semibold tracking-[-0.05em]">{score}%</p>
           <p className="mt-1 text-xs">role fit</p>
           {Boolean(job.scoreDetails?.unverifiedPoints) && job.scoreDetails?.evidenceScore != null && (
             <p className="mt-1 text-xs">{job.scoreDetails.evidenceScore}/100 based on available evidence</p>
           )}
        </div>
      </div>

      {breakdown.length > 0 && (
        <div>
          <div className="mb-3 flex items-center justify-between"><p className="text-xs font-semibold text-slate-300">Why it scored this way</p><span className="text-[10px] text-slate-600">transparent breakdown</span></div>
          <div className="jobs-breakdown">
            {breakdown.slice(0, 8).map((item, index) => {
              // Backend sends raw points per category (skill 30 / semantic 25 /
              // role 15 / seniority 15 / domain 10 / location 5). Never treat
              // small point values as 0-1 fractions (roleTitle=1 showed as 100).
              const component = job.scoreDetails?.components?.find(entry => entry.key === item.label);
              const legacyUnverified = item.label === 'responsibilitySemantic' && !component?.unverified &&
                job.scoreDetails?.responsibilityMatches?.length === 0;
              const max = component?.maxPoints ?? BREAKDOWN_MAX[item.label] ?? 100;
              const shown = component?.points ?? item.value;
              const pct = max > 0 ? Math.max(4, Math.min(100, (shown / max) * 100)) : 4;
              return (
                 <div key={`${item.label}-${index}`} className="jobs-breakdown__row">
                  <div className="flex items-center justify-between gap-3"><span className="truncate text-[10px] capitalize text-slate-500">{component?.label ?? item.label.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ')}</span><span className="text-[11px] font-semibold text-slate-300">{legacyUnverified ? 'Unverified' : <>{component?.unverified && 'Unverified · '}{shown}<span className="text-slate-600">/{max}</span></>}</span></div>
                   {component?.reason && <p className="mt-1 text-xs">{component.reason}</p>}
                  {!legacyUnverified && !component?.unverified && <div className="mt-2 h-1 overflow-hidden rounded-full jobs-meter"><div className="h-full rounded-full" style={{ width: `${pct}%` }} /></div>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {Boolean(job.scoreDetails?.unverifiedPoints) && <p className="mt-2 text-xs">{job.scoreDetails?.unverifiedPoints} points were awarded for unverified criteria before score caps. Best match sorts by the score supported by available evidence.</p>}
      {Boolean(job.scoreDetails?.dutyRankingAdjustment) && (
        <p className="mt-2 text-xs">Best match ranks this job {job.scoreDetails?.dutyRankingAdjustment} points lower because {job.scoreDetails?.responsibilityMatches?.length ? 'the listed duties have no direct résumé evidence' : 'the listing has no verifiable duties'}. The fit score shown above still reflects the breakdown.</p>
      )}

      {job.scoreDetails && (Boolean(job.scoreDetails.seniorityPenalty) || job.scoreDetails.scoreCap !== null && job.scoreDetails.scoreCap !== undefined || job.scoreDetails.scoreCapReasons?.length || job.scoreDetails.semanticStatus === 'keyword-only') && (
        <div className="rounded-xl border border-amber-400/15 bg-amber-400/[0.04] p-4">
          <p className="text-[11px] font-semibold text-amber-200">Scoring safeguards</p>
          <div className="mt-2 space-y-1 text-[11px] leading-5 text-stone-500">
            {job.scoreDetails.seniorityPenalty !== undefined && job.scoreDetails.seniorityPenalty !== 0 ? <p>Seniority adjustment: −{job.scoreDetails.seniorityPenalty} points ({displayValue(job.scoreDetails.candidateSeniority) || 'unknown'} candidate → {displayValue(job.scoreDetails.jobSeniority) || 'unknown'} role).</p> : null}
            {job.scoreDetails.scoreCap !== null && job.scoreDetails.scoreCap !== undefined ? <p>Score capped at {job.scoreDetails.scoreCap}/100.</p> : null}
            {job.scoreDetails.scoreCapReasons?.length ? <p>Cap reasons: {job.scoreDetails.scoreCapReasons.map(displayValue).join('; ')}</p> : null}
            {job.scoreDetails.semanticStatus === 'keyword-only' ? <p>Semantic model unavailable; this fit score uses limited keyword evidence.</p> : null}
          </div>
        </div>
      )}

      {job.scoreDetails?.skillEvidence?.length ? (
        <div className="job-evidence-box rounded-xl border p-3.5">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-semibold text-slate-300">Skill evidence ({job.scoreDetails.skillEvidence.length})</span>
            <div className="flex items-center gap-2.5 text-[10px]">
              <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">● demonstrated</span>
              <span className="inline-flex items-center gap-1 text-sky-400 font-medium">● declared</span>
              <span className="inline-flex items-center gap-1 text-slate-500">○ unverified</span>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {job.scoreDetails.skillEvidence.map((item, index) => {
              const src = item.source || 'unverified';
              return (
                <span key={`${displayValue(item.skill)}-${index}`} className={`job-evidence-chip job-evidence-chip--${src}`}>
                  <span className="font-semibold">{displayValue(item.skill)}</span>
                  <span className="job-evidence-chip__source">{src}</span>
                </span>
              );
            })}
          </div>
        </div>
      ) : null}

      {job.scoreDetails?.responsibilityMatches?.length ? (
        <details className="job-evidence-box rounded-xl border border-slate-200/80 bg-white/70 p-3.5 group shadow-sm">
          <summary className="flex cursor-pointer items-center justify-between text-[11px] font-semibold select-none list-none text-slate-800">
            <span className="flex items-center gap-2">
              <span>Responsibility coverage</span>
              <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium border ${
                job.scoreDetails.responsibilityMatches.filter(r => r.supported).length > 0
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                  : 'bg-amber-50 text-amber-700 border-amber-300'
              }`}>
                {job.scoreDetails.responsibilityMatches.filter(r => r.supported).length} of {job.scoreDetails.responsibilityMatches.length} supported{job.scoreDetails.responsibilityMatches.some(r => r.partial) && ` · ${job.scoreDetails.responsibilityMatches.filter(r => r.partial).length} partial`}
              </span>
            </span>
            <ChevronDown size={14} className="text-slate-500 transition-transform duration-200 group-open:rotate-180" />
          </summary>
          <div className="mt-3 space-y-2 border-t border-slate-200/80 pt-3 text-[11px]">
            {job.scoreDetails.responsibilityMatches.map((item, index) => (
              <div key={`${displayValue(item.responsibility)}-${index}`} className="flex items-start gap-2">
                <span className={`mt-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${item.supported ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                <div className="min-w-0 flex-1 leading-relaxed">
                  <span className="font-semibold text-slate-800">{displayValue(item.responsibility)}</span>
                  <span className={item.supported ? 'text-slate-600 font-medium' : 'text-slate-500 italic'}>
                    {' '}— {item.supported ? 'Supported' : item.partial ? 'Partially supported' : 'No direct match'}
                    {item.evidence ? <span className="block mt-0.5 text-[10px] text-slate-600 font-normal not-italic">Matched from: &ldquo;{displayValue(item.evidence)}&rdquo;</span> : null}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="job-skill-card job-skill-card--matched rounded-xl border p-4">
          <div className="job-skill-card__title flex items-center gap-2 text-[11px] font-semibold"><Check size={13} /> Matched skills</div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {job.matchedSkills?.length ? job.matchedSkills.map((skill) => (
              <span key={displayValue(skill)} className="job-skill-pill job-skill-pill--matched">
                {displayValue(skill)}
              </span>
            )) : <span className="text-[11px] text-slate-500">No explicit matched-skill list returned.</span>}
          </div>
        </div>
        <div className="job-skill-card job-skill-card--missing rounded-xl border p-4">
          <div className="job-skill-card__title flex items-center gap-2 text-[11px] font-semibold"><AlertCircle size={13} /> Skill gaps</div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {job.missingSkills?.length ? job.missingSkills.map((skill) => (
              <span key={displayValue(skill)} className="job-skill-pill job-skill-pill--missing">
                {displayValue(skill)}
              </span>
            )) : <span className="text-[11px] text-slate-500">No explicit required-skill gaps returned.</span>}
          </div>
        </div>
      </div>

      {(reasons.length > 0 || job.evidence?.length) && (
        <div className="rounded-xl border border-amber-400/15 bg-amber-400/[0.06] p-4">
          <p className="text-[11px] font-semibold text-amber-200">Why this job surfaced</p>
          <ul className="mt-2.5 space-y-2 text-[11px] leading-5 text-stone-500">
             {[...reasons, ...(job.evidence ?? [])].slice(0, 6).map((reason, index) => <li key={index} className="flex gap-2"><span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-amber-300/70" /><span>{displayValue(reason)}</span></li>)}
          </ul>
        </div>
      )}
      <p className="text-xs text-amber-200">Qualification status: {job.eligibility?.status === 'eligible' ? 'No explicit barrier detected; verify the full posting and work authorization.' : job.eligibility?.status === 'uncertain' ? `Unverified — ${job.eligibility.reasons?.join('; ') || 'check the full posting'}` : job.eligibility?.status === 'ineligible' ? `Known barrier — ${job.eligibility.reasons?.join('; ')}` : 'Not evaluated for this historical result.'}</p>
      {job.availability && <p className="text-xs text-amber-200">Availability: {job.availability.status}{job.availability.reason ? ` — ${displayValue(job.availability.reason)}` : ''}. Checked: {job.availability.checkedAt ? new Date(job.availability.checkedAt).toLocaleString() : 'not checked'}. Status may change; recheck before applying.</p>}

      {description && (
        <div className="rounded-xl border border-white/[0.055] bg-black/10 p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-slate-300">{job.descriptionQuality === 'snippet' ? 'Job snippet' : 'Job description'}</p>
            {job.source && <span className="text-[10px] text-slate-500">Source: {displayValue(job.source)}</span>}
          </div>
          <div className="relative mt-2.5">
            <div className={`text-xs leading-6 text-slate-400 whitespace-pre-line ${showFullDesc ? '' : 'line-clamp-4 max-h-24 overflow-hidden'}`}>
              {description}
            </div>
            {!showFullDesc && description.length > 250 && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/80 to-transparent" />
            )}
          </div>
          {description.length > 250 && (
            <button
              type="button"
              onClick={() => setShowFullDesc(prev => !prev)}
              className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-amber-300 hover:text-amber-200 transition-colors"
            >
              {showFullDesc ? 'Show less' : 'Read full description'}
              <ChevronDown size={12} className={`transition-transform duration-200 ${showFullDesc ? 'rotate-180' : ''}`} />
            </button>
          )}
        </div>
      )}

      {/* Inline Match-Improving Suggestions Section */}
      {selectedResume && (
        <div className="rounded-2xl border border-amber-200 bg-gradient-to-br from-amber-50/70 via-white to-stone-50 p-4 shadow-sm">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-stone-200/80">
            <div className="flex items-center gap-2">
              <span className="p-1.5 rounded-lg bg-amber-100 text-amber-800">
                <Sparkles size={16} className="fill-amber-600" />
              </span>
              <div>
                <h4 className="text-xs font-bold text-stone-900">
                  Suggestions to Improve Match Score for this Role
                </h4>
                <p className="text-[11px] text-stone-500">
                  Tailored suggestions to boost ATS alignment and semantic similarity
                </p>
              </div>
            </div>
            {inlineSuggestions.length > 0 && (
              <span className="rounded-full bg-amber-100 text-amber-900 border border-amber-300 px-2.5 py-0.5 text-[10px] font-bold">
                {inlineSuggestions.length} available
              </span>
            )}
          </div>

          <div className="mt-3 space-y-2.5">
            {loadingSuggestions ? (
              <div className="flex items-center gap-2 py-3 text-xs text-stone-500">
                <Loader2 size={15} className="animate-spin text-amber-600" />
                <span>Analyzing role criteria & generating match-improving suggestions…</span>
              </div>
            ) : inlineSuggestions.length > 0 ? (
              <div className="space-y-2">
                {inlineSuggestions.slice(0, 3).map((sug, idx) => (
                  <div
                    key={sug.id || idx}
                    className="rounded-xl border border-stone-200 bg-white p-3 text-xs shadow-xs hover:border-amber-400 transition-all"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-stone-800 text-[11px]">
                        {sug.section === 'experience' ? 'Work Experience' : 'Projects'} · Bullet #{(sug.bulletIndex ?? 0) + 1}
                      </span>
                      {sug.verifiedSkillsUsed?.length ? (
                        <span className="text-[10px] text-emerald-800 font-semibold bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                          {sug.verifiedSkillsUsed.slice(0, 3).join(', ')} verified
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1.5 text-stone-700 leading-relaxed text-[11px]">
                      &ldquo;{sug.suggestedText}&rdquo;
                    </p>
                    <div className="mt-2 flex items-center justify-between border-t border-stone-100 pt-1.5 text-[10px]">
                      <span className="text-stone-600 italic">
                        <strong className="text-stone-700 not-italic">Why this helps:</strong> {sug.rationale}
                      </span>
                      <button
                        type="button"
                        onClick={() => setIsTailoring(true)}
                        className="font-bold text-amber-800 hover:text-amber-900 underline ml-2 shrink-0 cursor-pointer"
                      >
                        Review in Studio →
                      </button>
                    </div>
                  </div>
                ))}
                {inlineSuggestions.length > 3 && (
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[11px] text-stone-500">
                      +{inlineSuggestions.length - 3} more bullet improvement{inlineSuggestions.length - 3 !== 1 ? 's' : ''} available
                    </span>
                    <button
                      type="button"
                      onClick={() => setIsTailoring(true)}
                      className="text-[11px] font-bold text-amber-800 hover:text-amber-900 underline"
                    >
                      View all in Studio
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-xs text-stone-600 space-y-1.5 bg-stone-50 rounded-xl p-3 border border-stone-200">
                {job.missingSkills?.length ? (
                  <p>
                    <strong className="text-stone-800">Address skill gaps:</strong> Highlight any relevant exposure to{' '}
                    <span className="font-semibold text-rose-700">{job.missingSkills.join(', ')}</span> in your project summaries or coursework.
                  </p>
                ) : (
                  <p>
                    All required skills are demonstrated in your profile! Open the studio below to fine-tune bullet impact and maximize ATS score.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

       <div className="job-detail__actions flex flex-wrap items-center gap-3 border-t pt-5">
          {selectedResume && (
            <button
              type="button"
              onClick={() => setIsTailoring((prev) => !prev)}
              className="jh-button-primary bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-stone-950 font-bold flex items-center gap-2 px-4 py-2 rounded-xl shadow-lg shadow-amber-500/20 transition-all"
            >
              <Sparkles size={16} className="text-stone-950 fill-stone-950" />
              <span>{isTailoring ? 'Hide Tailoring Studio' : 'Tailor Resume for this Job'}</span>
            </button>
          )}
          {onRecheck&&<button onClick={onRecheck} disabled={checking} className="jh-button-ghost">{checking?'Checking…':'Check current availability'}</button>}
          {onReportClosed&&job.availability?.status!=='closed'&&<button onClick={onReportClosed} disabled={checking} className="jh-button-ghost">Report expired / closed</button>}
           {external && job.availability?.status !== 'closed' ? <a href={external} target="_blank" rel="noopener noreferrer" className="jh-button-primary">View role <ArrowUpRight size={14} /></a> : <span className="text-xs text-slate-600">{job.availability?.status === 'closed' ? 'Closed posting — link disabled' : 'Original job link unavailable'}</span>}
        <span className="text-[10px] text-slate-700">Fit score should guide prioritization, not replace reading the full JD.</span>
      </div>

      {isTailoring && selectedResume && (
        <div className="mt-6 border-t border-amber-500/20 pt-6">
          <ResumeTailorStudio
            resumeId={selectedResume}
            jobId={String(job.id ?? job.jobId)}
            runId={runId}
            jobTitle={displayValue(job.title) || 'Role'}
            companyName={displayValue(job.company) || ''}
            initialSuggestions={inlineSuggestions}

            onClose={() => setIsTailoring(false)}
          />
        </div>
      )}
    </div>
  );
}

export default function JobsPage() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [resumes, setResumes] = useState<Resume[]>([]);
  const [selectedResume, setSelectedResume] = useState('');
  const selectedResumeName = useMemo(() => {
    const r = resumes.find(item => item.id === selectedResume);
    return r?.fileName || r?.file_name || '';
  }, [resumes, selectedResume]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [runId, setRunId] = useState<string | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [sources, setSources] = useState<NonNullable<RecommendationResponse['sources']>>([]);
  const [rejectedReasons, setRejectedReasons] = useState<Record<string, number>>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const [checkingAvailability,setCheckingAvailability]=useState(false);
  const requestSequence = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const [showFilters, setShowFilters] = useState(true);
  const [loadingResumes, setLoadingResumes] = useState(true);
  const [resumeLoadError, setResumeLoadError] = useState('');
  const [resumeReload, setResumeReload] = useState(0);
  const [searchText, setSearchText] = useState('');
  const [listLocation, setListLocation] = useState('');
  const [mobileDetail, setMobileDetail] = useState(false);
  const mobileBackRef = useRef<HTMLButtonElement>(null);
  const returnToJob = useRef<HTMLButtonElement | null>(null);
  const [prefs, setPrefs] = useState({ targetRole: '', location: 'India', minScore: 0, workMode: '', keywords: '', daysPosted: '7' });
  const [targetRoles, setTargetRoles] = useState<string[]>([]);
  const [roleDiscovery, setRoleDiscovery] = useState<any>(null);
  const [roleDiscoveryError, setRoleDiscoveryError] = useState('');

  const [lastRunDiagnostics, setLastRunDiagnostics] = useState<any>({});
  const [includeUnknownDates, setIncludeUnknownDates] = useState(true);
  const [verifiedOpenOnly, setVerifiedOpenOnly] = useState(false);
  const [includeUnknownLocations, setIncludeUnknownLocations] = useState(true);
  const [sortBy, setSortBy] = useState<'match' | 'newest'>('match');
  const discoverySequence = useRef(0);
  const manualRoles = useRef(false);
  const [discovering, setDiscovering] = useState(false);
  const [newRoleInput, setNewRoleInput] = useState('');
  const [showRoleEvidence, setShowRoleEvidence] = useState(false);

  const handleAddCustomRole = () => {
    const trimmed = newRoleInput.trim();
    if (!trimmed) return;
    if (targetRoles.length >= 3) return;
    if (!targetRoles.includes(trimmed)) {
      manualRoles.current = true;
      setTargetRoles((current) => [...current, trimmed]);
    }
    setNewRoleInput('');
  };

  useEffect(() => {
    let cancelled = false;
    setLoadingResumes(true); setResumeLoadError('');
    (async () => {
      try {
        const [resumeResponse, profileResponse] = await Promise.all([
          api.get('/resumes'),
          api.get('/profile/job-preferences').catch(() => ({ data: {} })),
        ]);
         if (cancelled) return;
         const list = (resumeResponse.data as { resumes?: Resume[] })?.resumes ?? [];
        setResumes(list);
        if (list.length) setSelectedResume((value) => value || list[0].id);

         const profile = profileResponse.data as { preferences?: SavedPreferences; profile?: { preferences?: SavedPreferences } };
         const preferences = profile?.preferences ?? profile?.profile?.preferences;
        const roles = preferences?.target_roles ?? preferences?.targetRoles;
        const locations = preferences?.locations;
         setPrefs((current) => ({
          ...current,
           targetRole: current.targetRole || roles?.[0] || '',
            location: locations?.join('; ') || current.location || 'India',
          workMode: (preferences?.work_modes ?? preferences?.workModes ?? []).join(','),
         }));
         if (roles?.length) { setTargetRoles(roles.slice(0, 3)); manualRoles.current=true; }
      } catch (err) {
        if (!cancelled) setResumeLoadError(getApiErrorMessage(err));
      } finally { if (!cancelled) setLoadingResumes(false); }
    })();
    return () => { cancelled = true; };
  }, [resumeReload]);

  useEffect(() => {
    if (!selectedResume) return;
    const sequence = ++discoverySequence.current;
    const sequenceRef=discoverySequence;
    const controller = new AbortController();
     setDiscovering(true);setRoleDiscovery(null);setJobs([]);setRunId(null);setNextOffset(null);setTotal(0);setMobileDetail(false);
    if (!manualRoles.current) setTargetRoles([]);
    setRoleDiscoveryError('');
    void api.post('/recommendation-runs/roles', { resumeId: selectedResume }, { timeout: 90000, signal:controller.signal })
      .then(({ data }) => { if (sequence === discoverySequence.current && data?.roleDiscovery) { setRoleDiscovery(data.roleDiscovery); if(!manualRoles.current) setTargetRoles((data.roleDiscovery.roles ?? []).slice(0, 3).map((r: any) => r.title)); if(data.roleDiscovery.warning)setRoleDiscoveryError(data.roleDiscovery.warning); } })
      .catch(() => { if (sequence === discoverySequence.current&&!controller.signal.aborted) { setRoleDiscovery(null); setRoleDiscoveryError('Role suggestions are unavailable right now. Add up to three roles manually; no search has been submitted.'); } })
      .finally(()=>{if(sequence===discoverySequence.current)setDiscovering(false);});
    return ()=>{controller.abort();sequenceRef.current=sequence+1;};
  }, [selectedResume]);

  // Applies either an inline (cache/idempotency) response or the results page
  // of a completed run to component state.
  const applyRecommendationResponse = (result: RecommendationResponse, sequence: number, opts: { resumeFileName: string; runId?: string }) => {
    if (sequence !== requestSequence.current) return;
    const raw = result?.recommendations ?? result?.results ?? [];
    const mapped = raw.map(mapRecommendation);
    setJobs(mapped);
    setShowFilters(false);
    setRunId(opts.runId ?? result?.runId ?? null);
    if (result?.roleDiscovery) setRoleDiscovery(result.roleDiscovery);
    setLastRunDiagnostics({ ...result, resumeFileName: opts.resumeFileName });
    setNextOffset(result?.nextOffset ?? null);
    setTotal(result?.returnedCount ?? result?.total ?? mapped.length);
    setSources(result?.sources ?? []);
    setRejectedReasons(result?.rejectedReasons ?? {});
    setSelectedIndex(0);
  };

  const runRecommendations = async (isRefresh = false) => {
    if (!selectedResume) return setError('Choose a resume before generating matches.');
    // Role discovery and the resume list still loading used to abort the search
    // silently; say what is happening instead.
    if (discovering || loadingResumes) return setError('Still preparing your search profile — try Find matches again in a moment.');
    if (loading || refreshing) return;
    if (!prefs.location.trim()) return setError('Choose a location explicitly (for example India); remote is not a country.');
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const sequence = ++requestSequence.current;
     setJobs([]); setRunId(null); setNextOffset(null); setTotal(0); setSelectedIndex(0); setMobileDetail(false); setSources([]); setRejectedReasons({});
    setError('');
     if (isRefresh) setRefreshing(true);
     else setLoading(true);
    const settle = () => { if (sequence === requestSequence.current) { setLoading(false); setRefreshing(false); activeRequest.current = null; } };
    try {
      const payload = {
        resumeId: selectedResume,
         targetRoles: targetRoles.slice(0, 3).filter(Boolean),
         locations: prefs.location.split(';').map(s=>s.trim()).filter(Boolean),
        workModes: prefs.workMode.split(',').map((value) => value.trim()).filter(Boolean),
          daysPosted: prefs.daysPosted ? Number(prefs.daysPosted) : null,
          sortBy, includeUnknownDates, verifiedOpenOnly, includeUnknownLocations,
        ...(prefs.keywords.trim() ? { keywords: prefs.keywords.trim() } : {}),
        ...(isRefresh ? { forceRefresh: true, idempotencyKey: crypto.randomUUID() } : {}),
      };
      // The pipeline takes 125-230s server-side; Render's proxy severs
      // synchronous requests at ~100s (502), so the API answers 202 with a
      // runId and we poll GET /:id until the run settles.
      const response = await api.post('/recommendation-runs', payload, { timeout: 60000, signal: controller.signal });
      if (sequence !== requestSequence.current) return;
      const started = response.data as RecommendationResponse;
      let runStatus = (started.status ?? '').toLowerCase();
      const startedRunId = started.runId;
      if (runStatus === 'failed') {
        const code = String(started.error_code ?? started.errorCode ?? '');
        throw new Error(RECOMMENDATION_FAILURE_MESSAGES[code] ?? RECOMMENDATION_FAILURE_MESSAGES.RECOMMENDATION_FAILED);
      }
      if (!startedRunId || (runStatus !== 'running' && runStatus !== 'pending')) {
        // Cache/idempotency hit: results came back inline.
        return applyRecommendationResponse(started, sequence, { resumeFileName: selectedResumeName });
      }

      // Poll until completed|failed: ~2.5s interval, 8 min cap (abandoned runs
      // are reaped server-side after 15 min, so a wedge resolves either way).
      const POLL_INTERVAL_MS = 2500;
      const POLL_DEADLINE_MS = 8 * 60 * 1000;
      const pollStartedAt = Date.now();
      let pollFailures = 0;
      while (runStatus === 'running' || runStatus === 'pending' || runStatus === '') {
        if (sequence !== requestSequence.current || controller.signal.aborted) return;
        if (Date.now() - pollStartedAt > POLL_DEADLINE_MS) {
          throw new Error('The match search is taking longer than expected. It keeps running in the background — try refreshing in a few minutes.');
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        if (sequence !== requestSequence.current || controller.signal.aborted) return;
        let statusResponse;
        try {
          statusResponse = await api.get(`/recommendation-runs/${startedRunId}`, { timeout: 30000, signal: controller.signal });
          pollFailures = 0;
        } catch (pollErr) {
          // The run's heavy phase can starve the DB pool and fail a poll;
          // the run keeps going, so tolerate a few failures before giving up.
          if (++pollFailures >= 3) throw pollErr;
          continue;
        }
        const run = (statusResponse.data as any)?.run;
        runStatus = String(run?.status ?? '').toLowerCase();
        if (runStatus === 'failed') {
          const code = String(run?.error_code ?? '');
          throw new Error(RECOMMENDATION_FAILURE_MESSAGES[code]
            ?? 'The match search failed while ranking jobs. Try refreshing — cached provider results make the next run much faster.');
        }
      }
      if (runStatus !== 'completed') return;
      if (sequence !== requestSequence.current) return;

      // Fetch page one of the finished run, same shape as the old sync response.
      const resultsResponse = await api.get(`/recommendation-runs/${startedRunId}/results`, { params: { offset: 0, limit: 20 }, timeout: 60000, signal: controller.signal });
      if (sequence !== requestSequence.current) return;
      applyRecommendationResponse(resultsResponse.data as RecommendationResponse, sequence, { resumeFileName: selectedResumeName, runId: startedRunId });
    } catch (err) {
      if (sequence === requestSequence.current && !controller.signal.aborted) setError(getApiErrorMessage(err));
    } finally {
      settle();
    }
  };

  const loadMore = async () => {
    if (!runId || nextOffset === null || loadingMore) return;
    const sequence = requestSequence.current;
    const expectedRun = runId;
    const expectedOffset = nextOffset;
    setLoadingMore(true);
    try {
      const response = await api.get(`/recommendation-runs/${expectedRun}/results`, { params: { offset: expectedOffset, limit: 20 } });
      if (sequence !== requestSequence.current) return;
       const result = response.data as RecommendationResponse;
       setJobs((current) => [...current, ...(result.results ?? []).map(mapRecommendation)]);
       setNextOffset(result.nextOffset ?? null);
    } catch (err) { if (sequence === requestSequence.current) setError(getApiErrorMessage(err)); }
    finally { if (sequence === requestSequence.current) setLoadingMore(false); }
  };

  useEffect(() => {
    const sequence = requestSequence.current;
    const requestRef = activeRequest;
    const sequenceRef = requestSequence;
    return () => { requestRef.current?.abort(); if (sequenceRef.current === sequence) sequenceRef.current++; };
    // Run when the user switches the resume; filter changes are applied explicitly.
  }, [selectedResume]);

  const visibleJobs = useMemo(() => {
    const filtered = jobs.filter(
      (job) =>
        scoreOf(job) >= prefs.minScore &&
        (!searchText.trim() || `${job.title} ${job.company || ''}`.toLocaleLowerCase().includes(searchText.trim().toLocaleLowerCase())) &&
        (!listLocation || (job.location || '').toLocaleLowerCase().includes(listLocation.toLocaleLowerCase()))
    );
    return filtered.slice().sort((a, b) => {
      if (sortBy === 'newest') {
        const da = Date.parse(a.postedAt || '') || 0;
        const db = Date.parse(b.postedAt || '') || 0;
        return (db - da) || (scoreOf(b) - scoreOf(a));
      }
      const priority = (job: Job) => job.scoreDetails?.evidenceScore ?? (scoreOf(job) - (job.scoreDetails?.unverifiedPoints ?? job.scoreDetails?.dutyRankingAdjustment ?? 0));
      return (priority(b) - priority(a)) || (scoreOf(b) - scoreOf(a)) || ((a.eligibility?.status === 'eligible' ? 0 : 1) - (b.eligibility?.status === 'eligible' ? 0 : 1));
    });
  }, [jobs, prefs.minScore, searchText, listLocation, sortBy]);
  const selected = useMemo(() => {
    if (selectedJobId) {
      const found = visibleJobs.find((j) => String(j.id ?? j.jobId) === selectedJobId);
      if (found) return found;
    }
    return visibleJobs[Math.min(selectedIndex, Math.max(0, visibleJobs.length - 1))];
  }, [visibleJobs, selectedJobId, selectedIndex]);
  const topMatches = visibleJobs.filter((job) => (job.scoreDetails?.evidenceScore ?? scoreOf(job)) >= 75).length;
  const [reportCopied, setReportCopied] = useState(false);
  const copyMatches = async () => {
    try {
      await navigator.clipboard.writeText(buildMatchReport({
        jobs: visibleJobs,
        resumeFileName: lastRunDiagnostics.resumeFileName || selectedResumeName,
        runId,
        run: lastRunDiagnostics,
        roleDiscovery: lastRunDiagnostics.roleDiscovery,
        scope: 'loaded',
        total,
        filteredCount: visibleJobs.length,
      }));
      setReportCopied(true);
      setTimeout(() => setReportCopied(false), 2500);
    } catch {
      setError('Could not copy the report. Allow clipboard access and try again.');
    }
  };
  const recheckAvailability=async()=>{
    if(!runId||!selected)return;
    const id=selected.id??selected.jobId,sequence=requestSequence.current;
    setCheckingAvailability(true);
    try{const response=await api.post(`/recommendation-runs/${runId}/jobs/${id}/availability`,{}, {timeout:15000});if(sequence===requestSequence.current)setJobs(current=>current.map(j=>(j.id??j.jobId)===id?{...j,availability:response.data.availability}:j));}
    catch{setError('Availability check failed; do not assume the posting is open.');}finally{setCheckingAvailability(false);}
  };
  const reportClosed=async()=>{
    if(!runId||!selected||!window.confirm('Have you confirmed that the original posting is expired or closed? This hides it from your searches for 24 hours.'))return;
    const id=selected.id??selected.jobId,sequence=requestSequence.current;
    try{const response=await api.post(`/recommendation-runs/${runId}/jobs/${id}/report-closed`);if(sequence===requestSequence.current)setJobs(current=>current.map(j=>(j.id??j.jobId)===id?{...j,availability:response.data.availability}:j));}
    catch{setError('Could not save the closure report.');}
  };

  return (
    <div className="workspace-page jobs-page min-w-0 space-y-6 pb-10 [overflow-wrap:anywhere]">
      <section className="page-heading page-heading--compact flex flex-col justify-between gap-5 xl:flex-row xl:items-end">
        <div>
           <Eyebrow tone="blue">Ranked opportunities</Eyebrow>
           <h1>Jobs worth your attention.</h1>
           <p>Fit ranks relevance to your resume and preferences. It does not reuse your Resume Health score.</p>
        </div>
        <div className="jobs-heading-actions">
          <div className="resume-chip"><Briefcase size={18} /><div><small>Ranking from</small><b>{selectedResumeName || 'No resume selected'}</b></div>{selectedResumeName && <Tag tone="green">Active</Tag>}</div>
          <button onClick={() => runRecommendations(true)} disabled={refreshing || loading || discovering || !selectedResume} className="jh-button-ghost"><RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} /> Refresh matches</button>
        </div>
      </section>

      <div className="jobs-toolbar"><label className="search-field"><Search size={17}/><input id="job-search" name="job-search" aria-label="Search roles or companies in loaded matches" value={searchText} onChange={event=>{setSearchText(event.target.value);setSelectedIndex(0);setMobileDetail(false);}} placeholder="Search role or company" /></label><label className="jobs-location-field" htmlFor="job-list-location"><span className="sr-only">Filter loaded matches by location</span><input id="job-list-location" name="job-list-location" value={listLocation} onChange={event=>{setListLocation(event.target.value);setSelectedIndex(0);setMobileDetail(false);}} placeholder="All locations" /></label><button className={`filter-button ${showFilters?'filter-button--active':''}`} aria-expanded={showFilters} onClick={()=>setShowFilters(value=>!value)}><Filter size={15}/> Search preferences</button><div className="jobs-toolbar__count"><b>{visibleJobs.length}</b> shown · {topMatches} strong · {jobs.length} of {total} loaded</div></div>

      {showFilters && (
        <section className="jobs-filter-panel" aria-label="Search preferences">
          <div className="mb-4 flex items-center justify-between"><div className="flex items-center gap-2 text-xs font-semibold text-stone-300"><Filter size={14} className="text-amber-300" /> Search profile</div><button onClick={() => setShowFilters(false)} aria-label="Close search preferences" className="rounded-lg p-1.5 text-stone-500 hover:bg-white/5 hover:text-white"><X size={14} /></button></div>
          {/* Dedicated full-width Target Roles & AI Discovery Card */}
          <div className="target-roles-card rounded-xl border p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <label className="text-xs font-semibold text-slate-800 dark:text-slate-200">Target roles (up to 3)</label>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Pick from resume suggestions or type custom titles to focus job retrieval.</p>
              </div>
              <span className="text-[11px] font-semibold text-blue-600 dark:text-amber-300">{targetRoles.length}/3 selected</span>
            </div>

            {discovering && (
              <div className="flex items-center gap-1.5 text-xs text-blue-600 dark:text-amber-300">
                <Loader2 size={12} className="animate-spin shrink-0" />
                <span>Analyzing resume to suggest roles…</span>
              </div>
            )}

            {/* Selected Roles & Input Tag Container */}
            <div className="target-roles-box">
              {targetRoles.map((role, index) => (
                <span
                  key={`${role}-${index}`}
                  className="job-selected-role-tag"
                >
                  <Target size={12} className="shrink-0 opacity-70" />
                  <span className="max-w-[200px] truncate">{role}</span>
                  <button
                    type="button"
                    aria-label={`Remove role ${role}`}
                    onClick={() => {
                      manualRoles.current = true;
                      setTargetRoles((current) => current.filter((_, i) => i !== index));
                    }}
                    className="tag-remove-btn"
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}

              {targetRoles.length < 3 && (
                <div className="flex min-w-[160px] flex-1 items-center gap-1">
                  <input
                    id="target-role"
                    name="target-role"
                    aria-label="Add target role"
                    value={newRoleInput}
                    maxLength={80}
                    onChange={(e) => setNewRoleInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCustomRole();
                      }
                    }}
                    placeholder={targetRoles.length === 0 ? "Type role & press Enter" : "Add another role…"}
                    className="target-roles-input"
                  />
                  {newRoleInput.trim() && (
                    <button
                      type="button"
                      onClick={handleAddCustomRole}
                      className="target-roles-add-btn"
                    >
                      Add
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* AI Role Suggestions */}
            {roleDiscovery?.roles?.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-black/5 dark:border-white/5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="flex items-center gap-1.5 font-medium text-slate-700 dark:text-stone-300">
                    <Sparkles size={12} className="text-blue-600 dark:text-amber-300" /> Suggested from resume:
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowRoleEvidence((prev) => !prev)}
                    className="flex items-center gap-1 text-[10px] text-slate-500 dark:text-stone-500 transition-colors hover:text-slate-800 dark:hover:text-stone-300"
                  >
                    {showRoleEvidence ? 'Hide reasoning' : 'Why these roles?'}
                    <ChevronDown size={11} className={`transition-transform duration-200 ${showRoleEvidence ? 'rotate-180' : ''}`} />
                  </button>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {roleDiscovery.roles.map((role: any) => {
                    const isSelected = targetRoles.includes(role.title);
                    const isCapped = !isSelected && targetRoles.length >= 3;
                    return (
                      <button
                        key={role.title}
                        type="button"
                        disabled={isCapped}
                        onClick={() => {
                          manualRoles.current = true;
                          if (isSelected) {
                            setTargetRoles((current) => current.filter((r) => r !== role.title));
                          } else if (targetRoles.length < 3) {
                            setTargetRoles((current) => [...current, role.title]);
                          }
                        }}
                        title={isCapped ? 'Maximum 3 roles selected' : isSelected ? `Click to remove "${role.title}"` : role.reason}
                        className={`job-suggested-pill ${
                          isSelected
                            ? 'job-suggested-pill--selected'
                            : isCapped
                            ? 'job-suggested-pill--disabled'
                            : 'job-suggested-pill--available'
                        }`}
                      >
                        {isSelected ? <Check size={12} className="shrink-0" /> : <Plus size={12} className="shrink-0 opacity-60" />}
                        <span>{role.title}</span>
                      </button>
                    );
                  })}
                  {targetRoles.length === 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        manualRoles.current = false;
                        setTargetRoles(roleDiscovery.roles.slice(0, 3).map((r: any) => r.title));
                      }}
                      className="job-suggested-pill job-suggested-pill--available font-semibold text-blue-600 dark:text-amber-300 border-dashed"
                    >
                      Select all
                    </button>
                  )}
                </div>

                {showRoleEvidence && (
                  <div className="mt-2 space-y-2 role-evidence-box text-xs">
                    <div className="flex items-center justify-between border-b border-black/5 dark:border-white/5 pb-1.5 text-[10px] text-slate-500 dark:text-stone-500">
                      <span>Evidence discovery · {roleDiscovery.source} ({roleDiscovery.model || 'deterministic fallback'})</span>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {roleDiscovery.roles.map((role: any) => (
                        <div key={role.title} className="role-evidence-card space-y-1">
                          <span className="role-evidence-card-title text-blue-600 dark:text-amber-200 font-semibold">{role.title}</span>
                          <p className="role-evidence-card-desc text-[10px] text-slate-600 dark:text-stone-400 leading-relaxed">{role.reason}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {roleDiscoveryError && <p className="mt-2 text-xs text-red-500 dark:text-amber-300">{roleDiscoveryError}</p>}
          </div>

          {/* Search Scope & Filters Grid */}
          <div className="mt-4 grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 [&>div]:min-w-0">
             <div><label htmlFor="job-resume" className="text-[10px] font-medium text-slate-600">Resume</label><select id="job-resume" value={selectedResume} onChange={(event) => setSelectedResume(event.target.value)} className="jh-input mt-1.5">{resumes.map((resume) => <option key={resume.id} value={resume.id}>{resume.fileName ?? resume.file_name ?? resume.id.slice(0, 8)}</option>)}</select></div>
             <div><label htmlFor="job-location" className="text-[10px] font-medium text-slate-600">Location (semicolon-separated)</label><input id="job-location" value={prefs.location} onChange={(event) => setPrefs((current) => ({ ...current, location: event.target.value }))} className="jh-input mt-1.5" placeholder="India; Bengaluru" /></div>
             <div><label htmlFor="job-work-mode" className="text-[10px] font-medium text-slate-600">Work mode (comma-separated)</label><input id="job-work-mode" value={prefs.workMode} onChange={(event) => setPrefs((current) => ({ ...current, workMode: event.target.value }))} className="jh-input mt-1.5" placeholder="remote,hybrid" /></div>
             <div><label htmlFor="job-min-fit" className="text-[10px] font-medium text-slate-600">Minimum fit score</label><input id="job-min-fit" type="number" min={0} max={100} value={prefs.minScore} onChange={(event) => setPrefs((current) => ({ ...current, minScore: Math.max(0, Math.min(100, Number(event.target.value) || 0)) }))} className="jh-input mt-1.5" /></div>
             <div><label htmlFor="job-keywords" className="text-[10px] font-medium text-slate-600">Keywords in job text</label><input id="job-keywords" value={prefs.keywords} onChange={(event) => setPrefs((current) => ({ ...current, keywords: event.target.value }))} className="jh-input mt-1.5" /></div>
             <div><label htmlFor="job-freshness" className="text-[10px] font-medium text-slate-600">Freshness</label><select id="job-freshness" name="job-freshness" aria-label="Freshness" value={prefs.daysPosted || 'any'} onChange={(event) => setPrefs((current) => ({ ...current, daysPosted: event.target.value === 'any' ? '' : event.target.value }))} className="jh-input mt-1.5"><option value="1">24 hours</option><option value="3">3 days</option><option value="7">7 days</option><option value="30">30 days</option><option value="any">Any date</option></select></div>
             <div><label htmlFor="job-sort" className="text-[10px] font-medium text-slate-600">Sort</label><select id="job-sort" name="job-sort" value={sortBy} onChange={(event) => setSortBy(event.target.value as 'match' | 'newest')} className="jh-input mt-1.5"><option value="match">Best match</option><option value="newest">Newest</option></select></div>
          </div>
           <div className="mt-4 flex flex-wrap gap-4 border-t border-white/[0.055] pt-4 text-[10px] text-slate-500"><label htmlFor="job-unknown-dates"><input id="job-unknown-dates" name="job-unknown-dates" type="checkbox" checked={includeUnknownDates} onChange={(e) => setIncludeUnknownDates(e.target.checked)} /> Include unknown dates</label><label htmlFor="job-verified-only"><input id="job-verified-only" name="job-verified-only" type="checkbox" checked={verifiedOpenOnly} onChange={(e) => setVerifiedOpenOnly(e.target.checked)} /> Verified open only</label></div><div className="mt-3 flex flex-wrap items-center justify-between gap-3"><p className="text-[10px] leading-4 text-slate-600">Review roles and search scope before retrieving matches. Fit scores are evidence summaries, not hiring probabilities.</p><button onClick={() => runRecommendations(false)} disabled={loading || refreshing} className="jh-button-primary">{loading || refreshing ? <><Loader2 size={14} className="animate-spin" /> Searching…</> : <><Search size={14} /> Find matches</>}</button></div>
        </section>
      )}

       {jobs.some(job => job.scoreDetails?.semanticStatus === 'keyword-only') && <p role="status" className="text-sm text-amber-300">Some matches use keyword evidence only because semantic scoring was unavailable.</p>}
      {error && <div role="alert" className="rounded-2xl border border-rose-400/15 bg-rose-400/[0.05] p-4 text-xs text-rose-200">{typeof error === 'string' ? error : JSON.stringify(error)}</div>}
       {resumeLoadError && <div role="alert">Could not load your resumes: {resumeLoadError} <button type="button" className="jh-button-ghost" onClick={() => setResumeReload(value => value + 1)}>Retry loading resumes</button></div>}
      {showFilters&&<label className="block text-xs text-slate-400" htmlFor="job-unknown-locations"><input id="job-unknown-locations" name="job-unknown-locations" type="checkbox" checked={includeUnknownLocations} onChange={e=>setIncludeUnknownLocations(e.target.checked)}/> Include jobs with unverified applicant location (India-only searches always require confirmed location eligibility)</label>}
       {(runId || sources.length > 0 || Object.keys(rejectedReasons).length > 0) && <details className="jobs-diagnostics"><summary>Search coverage and provider details {sources.some(s => String(s.status).toLowerCase().includes('error')) ? '· some providers had issues' : sources.some(s => s.fallbackReason === 'budgetLimited' || s.status === 'budgetLimited') ? ' · provider budget reached' : ''}</summary><div className="jobs-diagnostics__body"><p>{lastRunDiagnostics.stages && <>{lastRunDiagnostics.stages.fetched} fetched entries. {lastRunDiagnostics.stages.unique} unique listings. {lastRunDiagnostics.stages.passedInitialFilters} passed initial filters. </>}{total} ranked. {jobs.length} loaded. {visibleJobs.length} shown. A job can count under more than one exclusion reason.</p>{sources.length > 0 ? <div className="mt-1 space-y-1">{sources.map((source, index) => <p key={`${displayValue(source.provider)}-${index}`} className="break-words"><strong>{displayValue(source.provider) || 'Provider unavailable'}</strong>: {displayValue(source.status) || 'status unavailable'} · {source.cacheHit === undefined ? 'cache unknown' : `cache ${displayValue(source.cacheHit)}`} · fetched {source.fetchedCount === undefined ? 'unknown' : displayValue(source.fetchedCount)}{displayValue(source.location) ? ` · ${displayValue(source.location)}` : ''}{displayValue(source.page) ? ` · page ${displayValue(source.page)}` : ''}{displayValue(source.fallbackReason) ? ` · fallback: ${displayValue(source.fallbackReason)}` : ''}{displayValue(source.errorCode) ? ` · error: ${displayValue(source.errorCode)}` : ''}</p>)}</div> : <p>Sources unavailable.</p>}{Object.keys(rejectedReasons).length > 0 && <p>Excluded: {Object.entries(rejectedReasons).map(([reason, count]) => `${displayValue(reason)} (${count})`).join(', ')}</p>}{lastRunDiagnostics.queries?.length ? <details><summary>Queries used ({lastRunDiagnostics.queries.length})</summary><pre>{JSON.stringify(lastRunDiagnostics.queries, null, 2)}</pre></details> : null}</div></details>}

       {loading || refreshing || loadingResumes ? (
        // Ranking can run 25–50 s behind provider scrapes + embeds — show a
        // structural skeleton of the results grid, not a bare spinner (§0 rule 7).
        <div className="space-y-4" aria-busy="true" aria-label="Ranking opportunities for this resume">
          <div className="flex items-center gap-2 text-xs text-slate-500"><Loader2 size={14} className="animate-spin" /> Ranking opportunities for this resume…</div>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="rounded-2xl border border-stone-800 bg-stone-900/60 p-5 animate-pulse">
                <div className="h-3.5 w-2/5 rounded bg-stone-800/70" />
                <div className="mt-3 h-3 w-3/5 rounded bg-stone-800/50" />
                <div className="mt-2.5 h-3 w-2/5 rounded bg-stone-800/40" />
                <div className="mt-4 h-7 w-24 rounded-lg bg-stone-800/50" />
              </div>
            ))}
          </div>
        </div>
       ) : resumeLoadError ? null : resumes.length === 0 ? (
        <div className="mx-auto max-w-xl rounded-3xl border border-white/[0.07] bg-white/[0.025] px-6 py-12 text-center">
          <span className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-amber-400/10 text-amber-300"><Briefcase size={23} /></span>
          <h2 className="mt-4 text-lg font-semibold text-white">Analyze a resume first</h2>
          <p className="mx-auto mt-2 max-w-md text-xs leading-5 text-slate-500">JobHunter needs a parsed resume profile before it can retrieve and rank relevant roles.</p>
          <Link to="/app/ats" className="jh-button-primary mt-5">Go to Resume Health <ChevronRight size={14} /></Link>
        </div>
      ) : visibleJobs.length === 0 ? (
        <div className="mx-auto max-w-xl rounded-3xl border border-white/[0.07] bg-white/[0.025] px-6 py-12 text-center">
          <span className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-stone-800 text-stone-500"><Search size={23} /></span>
           <h2 className="mt-4 text-lg font-semibold">{runId ? 'No matches in this view' : 'Review your roles and search scope'}</h2>
           <p className="mx-auto mt-2 max-w-md text-sm leading-6">{runId ? 'Clear list filters, lower minimum fit, or broaden your search scope. More stored matches may be available.' : 'Choose your resume, roles and location, then find matches.'}</p>
            <div className="mt-5 flex flex-wrap justify-center gap-2"><button onClick={() => runRecommendations(Boolean(runId))} className="jh-button-primary">{runId ? 'Search again' : 'Find matches'}</button><button onClick={() => {setSearchText('');setListLocation('');setPrefs(current=>({...current,minScore:0}));setSelectedIndex(0);}} className="jh-button-ghost">Clear list filters</button><button onClick={() => setShowFilters(true)} className="jh-button-ghost">Adjust preferences</button>{nextOffset !== null && <button className="jh-button-ghost" disabled={loadingMore} onClick={loadMore}>{loadingMore ? 'Loading…' : `Load more (${jobs.length} of ${total})`}</button>}</div>
        </div>
      ) : (
         <section className={`jobs-layout ${mobileDetail ? 'jobs-layout--detail' : ''}`}>
           <div className="job-list" aria-label="Ranked job matches">
              <div className="jobs-list-heading">
                <p>Ranked opportunities <span>· Showing {visibleJobs.length} of {total}</span></p>
                <button
                  type="button"
                  onClick={copyMatches}
                  className={`jobs-copy-report-btn ${reportCopied ? 'is-copied' : ''}`}
                  title="Copy loaded match report as Markdown"
                >
                  {reportCopied ? (
                    <>
                      <Check size={14} className="text-emerald-500" />
                      <span>Copied report!</span>
                    </>
                  ) : (
                    <>
                      <Copy size={14} />
                      <span>Copy report</span>
                    </>
                  )}
                </button>
              </div>
             <div>{visibleJobs.map((job, index) => {
               const jId = String(job.id ?? job.jobId);
               const isActive = selected ? String(selected.id ?? selected.jobId) === jId : index === selectedIndex;
               return (
                 <JobCard
                   key={jId || `${job.title}-${job.company}-${index}`}
                   job={job}
                   active={isActive}
                   onSelect={event => {
                     returnToJob.current = event.currentTarget;
                     setSelectedJobId(jId);
                     setSelectedIndex(index);
                     setMobileDetail(true);
                     requestAnimationFrame(() => {
                       if (mobileBackRef.current?.offsetParent) mobileBackRef.current.focus();
                     });
                   }}
                 />
               );
             })}</div>
             {nextOffset !== null && <button className="jh-button-ghost mt-4 w-full" disabled={loadingMore} onClick={loadMore}>{loadingMore ? 'Loading…' : `Load more (${jobs.length} of ${total})`}</button>}
           </div>

           <div className="jobs-detail-rail"><button ref={mobileBackRef} className="jobs-back" onClick={() => { setMobileDetail(false); requestAnimationFrame(() => returnToJob.current?.focus()); }}>← All matches</button>
             {selected ? (
                <JobDetail
                  job={selected}
                  runId={runId ?? undefined}
                  selectedResume={selectedResume}
                  onRecheck={recheckAvailability}
                  onReportClosed={reportClosed}
                  checking={checkingAvailability}
                />
              ) : (
                <div className="py-20 text-center text-sm text-slate-600">Select a job to inspect its match report.</div>
              )}
          </div>
        </section>
      )}
    </div>
  );
}
