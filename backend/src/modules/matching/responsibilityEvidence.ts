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

function describe(text: string) {
  const verbs = new Set<string>();
  const anchors = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []) {
    const action = Object.keys(actions).find(key => actions[key].test(word));
    if (action) verbs.add(action);
    else if (!generic.has(word)) anchors.add(word.replace(/s$/, ''));
  }
  return { text, verbs, anchors, skills: new Set(extractSkills(text)) };
}

export type ResponsibilityMatch = {
  responsibility: string;
  evidence: string | null;
  similarity: number;
  rawCosine: number;
  supported: boolean;
};

export function responsibilityMatches(
  responsibilities: string[],
  evidence: string[],
  similarity: (evidence: string, responsibility: string) => number | null,
): ResponsibilityMatch[] {
  const indexed = [...new Set(evidence)].filter(Boolean).map(describe);
  const seen = new Set<string>();
  const matches: ResponsibilityMatch[] = [];
  for (const responsibility of responsibilities) {
    const key = responsibility.trim().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const criterion = describe(responsibility);
    const candidates = indexed.flatMap(entry => {
      if (![...criterion.verbs].some(verb => entry.verbs.has(verb))) return [];
      if (![...criterion.skills].every(skill => entry.skills.has(skill))) return [];
      const overlap = [...criterion.anchors].filter(word => entry.anchors.has(word)).length;
      if (!overlap && !criterion.skills.size) return [];
      const raw = similarity(entry.text, responsibility);
      // With neither exact technology nor two shared details, require semantic
      // corroboration. High similarity cannot replace an action or a detail.
      if (!criterion.skills.size && overlap < 2 &&
          (criterion.anchors.size > 3 || raw === null || raw < 0.58)) return [];
      return [{ entry, overlap, raw }];
    }).sort((a, b) => b.overlap - a.overlap || (b.raw ?? -1) - (a.raw ?? -1));
    const best = candidates[0];
    matches.push({
      responsibility,
      evidence: best?.entry.text ?? null,
      supported: Boolean(best),
      rawCosine: best?.raw ?? 0,
      similarity: Math.max(0, best?.raw ?? 0),
    });
  }
  return matches;
}

export function responsibilityPoints(matches: ResponsibilityMatch[]): number {
  return matches.length ? Math.round(25 * matches.filter(match => match.supported).length / matches.length) : 0;
}
