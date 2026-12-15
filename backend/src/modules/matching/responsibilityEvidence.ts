import { extractSkills } from '../parsing/skillExtractor.js';

const actions: Readonly<Record<string, RegExp>> = {
  build: /^(?:build|built|develop|developed|development|implement|implemented|implementation|creat(?:e|ed|ing)|design|designed|designing|deliver|delivered|delivery|writ(?:e|ing)|wrote|engineer(?:ed|ing)?|integrat(?:e|ed|ion|ing)|train(?:ed|ing)?)$/,
  maintain: /^(?:maintain(?:ed|ing)?|maintenance|operat(?:e|ed|ion|ing)|scal(?:e|ed|ing)|expand(?:ed|ing)?|support(?:ed|ing)?)$/,
  verify: /^(?:test(?:ed|ing)?|validat(?:e|ed|ion|ing)|verif(?:y|ied|ication)|evaluat(?:e|ed|ion|ing))$/,
  diagnose: /^(?:debug(?:ged|ging)?|troubleshoot(?:ing)?|diagnos(?:e|ed|is)|resolv(?:e|ed|ing)|analy[sz](?:e|ed|ing)|analysis)$/,
  deploy: /^(?:deploy(?:ed|ing|ment)?|releas(?:e|ed|ing)|ship(?:ped|ping)?)$/,
  collaborate: /^(?:collaborat(?:e|ed|ion|ing)|liais(?:e|ed|ing)|lias(?:e|ed|ing)|coordinat(?:e|ed|ion|ing)|partner(?:ed|ing)?)$/,
  plan: /^(?:gather(?:ed|ing)?|refin(?:e|ed|ing)|defin(?:e|ed|ing)|scop(?:e|ed|ing))$/,
  document: /^(?:document(?:ed|ing)?|documentation)$/,
};
const generic = new Set('about across all also and are can code complex data efficient engineering environments every for from good highly including issues job latest logic mode modes more needs new only operations practices product relevant reliable role secure site skills software systems technical team technologies that the their through using well will with work worked would years your'.split(' '));

// Verify concrete parts of common compound duties without treating all software
// work as interchangeable. These concepts supplement exact named technology.
const concepts: Readonly<Record<string, RegExp>> = {
  frontend: /\b(?:front[ -]?end|user interfaces?|react|vue(?:\.js)?|angular|frontend components)\b/i,
  backend: /\b(?:back[ -]?end|server[ -]side|express(?:\.js)?|fastapi|node\.js)\b/i,
  api: /\b(?:apis?|endpoints?|fastapi)\b/i,
  database: /\b(?:databases?|postgres(?:ql)?|mysql|sqlite|mongodb|database persistence)\b/i,
  authentication: /\b(?:authentication|sign-in|oauth|jwt)\b/i,
  authorization: /\b(?:authorization|access control|role-based access)\b/i,
  messaging: /\b(?:messaging|message (?:brokers?|queues?)|kafka|rabbitmq)\b/i,
  caching: /\b(?:cach(?:e|es|ing))\b/i,
  pipeline: /\b(?:data pipelines?|reporting pipelines?|etl)\b/i,
};
const specialization = /\b(?:embedded (?:software|web applications?|target|systems?)|bare metal|firmware)\b/i;
const fullStack = /\b(?:front to back|front[- ]to[- ]back|full[- ]stack|front[ -]?end and back[ -]?end)\b/i;

function describe(text: string, isDuty = false) {
  const verbs = new Set<string>();
  const anchors = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []) {
    const action = Object.keys(actions).find(key => actions[key].test(word));
    if (action) verbs.add(action);
    else if (!generic.has(word)) anchors.add(word.replace(/s$/, ''));
  }
  const parts = new Set(Object.keys(concepts).filter(key => concepts[key].test(text)));
  if (isDuty && fullStack.test(text)) {
    parts.add('frontend');
    parts.add('backend');
  }
  // "Backend APIs" is one part. It cannot by itself establish two parts of a duty.
  if (isDuty && parts.has('api') && parts.has('backend') && !fullStack.test(text) &&
      !/\b(?:back[ -]?end services?|server[ -]side)\b\s*(?:,|and)\s*/i.test(text)) parts.delete('backend');
  return { text, verbs, anchors, parts, skills: new Set(extractSkills(text)) };
}

export type ResponsibilityMatch = {
  responsibility: string;
  evidence: string | null;
  similarity: number;
  rawCosine: number;
  supported: boolean;
  partial?: boolean;
};

export function responsibilityMatches(
  responsibilities: string[],
  evidence: string[],
  similarity: (evidence: string, responsibility: string) => number | null,
): ResponsibilityMatch[] {
  const indexed = [...new Set(evidence)].filter(Boolean).map(text => describe(text));
  const seen = new Set<string>();
  const matches: ResponsibilityMatch[] = [];
  for (const responsibility of responsibilities) {
    const key = responsibility.trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const criterion = describe(responsibility, true);
    const candidates = indexed.flatMap(entry => {
      if (![...criterion.verbs].some(verb => entry.verbs.has(verb))) return [];
      if (![...criterion.skills].every(skill => entry.skills.has(skill) ||
        (skill === 'API Design' && entry.parts.has('api') && entry.verbs.has('build')))) return [];
      if (specialization.test(responsibility) && !specialization.test(entry.text)) return [];
      const partCount = [...criterion.parts].filter(part => entry.parts.has(part)).length;
      const compound = criterion.parts.size >= 2;
      const missingMaintenance = fullStack.test(responsibility) && criterion.verbs.has('maintain') && !entry.verbs.has('maintain');
      const partial = compound && partCount >= 2 && (partCount < criterion.parts.size || missingMaintenance);
      if (compound && partCount < criterion.parts.size && !partial) return [];
      const overlap = [...criterion.anchors].filter(word => entry.anchors.has(word)).length;
      if (!overlap && !criterion.skills.size && !(compound && partCount >= 2)) return [];
      const raw = similarity(entry.text, responsibility);
      // With neither exact technology nor two shared details, require semantic
      // corroboration. High similarity cannot replace an action or a detail.
      if (!criterion.skills.size && overlap < 2 &&
          partCount < 2 && (criterion.anchors.size > 3 || raw === null || raw < 0.58)) return [];
      return [{ entry, overlap, raw, partial }];
    }).sort((a, b) => Number(a.partial) - Number(b.partial) || b.overlap - a.overlap || (b.raw ?? -1) - (a.raw ?? -1));
    const best = candidates[0];
    matches.push({
      responsibility,
      evidence: best?.entry.text ?? null,
      supported: Boolean(best && !best.partial),
      ...(best?.partial ? { partial: true } : {}),
      rawCosine: best?.raw ?? 0,
      similarity: Math.max(0, best?.raw ?? 0),
    });
  }
  return matches;
}

export function responsibilityPoints(matches: ResponsibilityMatch[], maxPoints = 25): number {
  return matches.length ? Math.round(maxPoints * matches.reduce((total, match) => total + (match.supported ? 1 : match.partial ? 0.5 : 0), 0) / matches.length) : 0;
}
