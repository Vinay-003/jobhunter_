import { extractSkills } from '../parsing/skillExtractor.js';
import { detectSeniority, yearRequirement, type CanonicalSeniority } from '../jobs/seniority.js';
export type RequirementGroup = { allOf: string[]; anyOf: string[]; required: boolean; confidence: number; evidence: string; start: number; end: number };
export type ParsedJobDescription = {
  title: string | null; seniority: CanonicalSeniority | 'junior' | 'lead' | null;
  requiredSkills: string[]; preferredSkills: string[]; responsibilities: string[];
  yearsExperience: number | null; minYears?: number | null; maxYears?: number | null;
  requirementGroups?: RequirementGroup[]; responsibilityEvidence?: Array<{ text: string; start: number; end: number; confidence: number }>;
  experienceEvidence?: { text: string; min: number; max: number | null; mandatory: boolean; professionalOnly: boolean };
  domainTerms: string[]; rawText: string;
};
const DOMAINS = ['fintech', 'healthcare', 'e-commerce', 'ecommerce', 'saas', 'cloud', 'ai', 'ml', 'machine learning', 'data', 'security', 'devops', 'blockchain', 'gaming', 'edtech'];
const HEADINGS: Array<[RegExp, 'required' | 'preferred' | 'responsibilities' | 'other']> = [
  [/^(?:(?:key|job|primary|core|roles?\s*(?:and|&)\s*)\s+)?(?:responsibilities|duties|roles?\s*(?:and|&)\s*responsibilities|what you(?:'|’)?ll do|what you will do|the role|your role|day.to.day|what you will be doing|what you'll be doing)$/i, 'responsibilities'],
  [/^(?:preferred|desired|nice.to.have|good.to.have|bonus|plus)(?:\s*(?:skills|qualifications|requirements|experience))?$/i, 'preferred'],
  [/^(?:core|key|primary|must.have|minimum|essential|required|technical)?\s*(?:requirements|qualifications|skills|experience|competencies|technical\s+skills)(?:\s*(?:&|and|\/)\s*(?:qualifications|skills|experience|requirements|competencies))?$|^(?:core|key|primary|must.have|minimum|essential|required|technical)$/i, 'required'],
  [/^(?:what we(?:'|’)?re looking for|who you are|what you (?:will )?bring|your qualifications|technical proficiencies|key competencies|required experience & skills(?: non-negotiables)?)$/i, 'required'],
];
function heading(line: string): 'required' | 'preferred' | 'responsibilities' | 'other' | null {
  const normalized = line.trim().replace(/^#{1,6}\s*/, '').replace(/[:\s]+$/, '').replace(/^\*+|\*+$/g, '').trim()
    // Numbered headings ("## 3. Required Skills") must classify like their bare form.
    .replace(/^\d+[.)]\s*/, '').trim();
  // Some feeds append a subsection label to an all-caps responsibility heading.
  if (/^(?:KEY |JOB |CORE )?RESPONSIBILITIES(?:\s|:)/.test(normalized) || /^key responsibilities\d+[.)]/i.test(normalized)) return 'responsibilities';
  if (/^what you['’]ll own\b/i.test(normalized)) return 'responsibilities';
  if (/^(?:as an? [\w -]{2,50} you will|the following are the observable outcomes of the individual fulfilling the role)$/i.test(normalized)) return 'responsibilities';
  if (/^(?:mandatory technical skills|minimum qualifications|qualifications and experience|skill sets|for that mission you['’]ll need)$/i.test(normalized)) return 'required';
  if (/^(?:career page|what else do you need to know)$/i.test(normalized)) return 'other';
  if (/^(?:how you['’]ll make an impact|your contribution and influence)$/i.test(normalized)) return 'responsibilities';
  if (/^what will help you thrive in this role$/i.test(normalized)) return 'preferred';
  if (/^(?:the difference you['’]ll make|about (?!the role$).+)$/i.test(normalized)) return 'other';
  const classified = HEADINGS.find(([pattern]) => pattern.test(normalized));
  if (classified) return classified[1];
  if (/^(?:you['’]ll work directly across|what makes you a strong fit)$/i.test(normalized)) return 'other';
  if (/^#{1,6}\s/.test(line) || /^(?:benefits|what we offer|success measures|non.technical requirements|about us|role overview|overview|company|location|compensation|education|application process|who we are|job details|application question\(s\))$/i.test(normalized)) return 'other';
  if (/^(?:key skills|work experience|employment type|work mode|job location)\s*:/i.test(normalized)) return 'other';
  return null;
}
export function formatJobDescription(jdText: string): string {
  // Preserve character offsets while recovering inline feed headings and bullets.
  const markdownBlocks = jdText.replace(/(\*\*[^*\n]{3,90}\*\*)([ \t]+)/g, (block, label, space, offset) =>
    heading(label) && (offset === 0 || /\s/.test(jdText[offset - 1])) ? label + '\n' + space.slice(1) : block);
  return markdownBlocks.replace(/[^\S\r\n](?=\*\*[^*\n]{3,90}\*\*)/g, (space, offset) => {
    const label = /^\*\*[^*\n]{3,90}\*\*/.exec(markdownBlocks.slice(offset + 1))?.[0];
    return label && heading(label) ? '\n' : space;
  }).replace(/[^\S\r\n](?=(?:(?:Key|Job|Core) Responsibilities(?=\d+[.)]|[\s:]|$)|(?:KEY|JOB|CORE) RESPONSIBILITIES\b|Qualifications and Experience\b|Key skills\s*:|What You['’]ll Own\b|Required Experience & Skills\b|[•◦▪·●])(?=[\s:•]|\d+[.)]|$))/g, '\n');
}

export function parseJd(jdText: string): ParsedJobDescription {
  const readable = formatJobDescription(jdText);
  const lines = [...readable.matchAll(/[^\n]+/g)].flatMap(match => {
    // HTML feeds sometimes glue a section heading to the preceding sentence.
    const suffix = /(?:What You['’]ll Do|What You Will Do|What We['’]re Looking For)\s*:?\s*$/.exec(match[0]);
    const split = suffix?.index ?? 0;
    return split
      ? [{ raw: match[0].slice(0, split), start: match.index, end: match.index + split },
         { raw: match[0].slice(split), start: match.index + split, end: match.index + match[0].length }]
      : [{ raw: match[0], start: match.index, end: match.index + match[0].length }];
  });
  const explicit = jdText.match(/^(?:job\s*title|title|role)\s*[:\-]\s*(.+)$/im);
  const first = lines[0]?.raw.replace(/^#+\s*/, '').trim() ?? '';
  const title = (explicit?.[1] ?? (first.length <= 100 && !/[.!?]\s/.test(first) ? first : '')).trim().slice(0, 120) || null;
  const levelText = title ?? '';
  const seniority: ParsedJobDescription['seniority'] = detectSeniority(levelText, jdText);
  let section: 'required' | 'preferred' | 'responsibilities' | 'other' = 'other';
  const experience: NonNullable<ParsedJobDescription['experienceEvidence']>[] = [];
  const groups: RequirementGroup[] = [];
  const responsibilityEvidence: NonNullable<ParsedJobDescription['responsibilityEvidence']> = [];
  const pushGroups = (unit: string, required: boolean, confidence: number, start: number, end: number) => {
    const found = [...new Set([...extractSkills(unit.replace(/\b(?:no|not|without|don't need|not required)\s+[\w.+#-]+(?:\s+required)?/gi, '')),
      ...(['Chroma', 'Qdrant', 'Pinecone', 'pgvector'].filter(skill => new RegExp(`\\b${skill}\\b`, 'i').test(unit)) )])];
    if (!found.length) return;
    const or = /\b(?:at least one(?: of)?|one or more|one of|either|any of|such as)\b/i.test(unit) || (found.length > 1 && /\s+or\s+/i.test(unit));
    groups.push({ allOf: or ? [] : found, anyOf: or ? found : [], required, confidence, evidence: unit, start, end });
  };
  // Markdown table state: a "Good to have" header cell marks that column (and
  // beyond) as preferred instead of letting it fall into the required section.
  let tablePreferredFrom = -1;
  let tableActive = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const nextSection = heading(line.raw);
    if (nextSection) { section = nextSection; continue; }
    const inline = line.raw.match(/^\s*(required|must.have|minimum|essential|preferred|desired|nice.to.have|good.to.have|bonus)\s*:\s*(.+)$/i);
    if (inline) section = /preferred|desired|nice|good|bonus/i.test(inline[1]) ? 'preferred' : 'required';
    const bulletPattern = /^\s*(?:[•\-*◦▪·●○■□▶►⁃–—✓✔➤➔]\s*|\d+[.)]\s+)/;
    const content = (inline?.[2] ?? line.raw).replace(bulletPattern, '').trim();
    const isBullet = bulletPattern.test(line.raw) || (index > 0 && /^\s*[-•]\s*$/.test(lines[index - 1].raw));
    const prose = [...content.matchAll(/[^.!?]+(?:[.!?]+|$)/g)];
    {
      const tenureClause = content.match(/(?:typically\s*:?\s*-?\s*|(?:minimum|at least)\s+)?\b\d{1,2}\s*(?:(?:[-–—]|to)\s*\d{1,2})?\+?\s*(?:years?|yrs?)(?:['’])?\s+(?:of\s+)?(?:[\w-]+\s+){0,5}experience\b/i)?.[0] ?? content;
      const tenure = yearRequirement(tenureClause.replace(/(?<=\d)[’'](?=\s+experience)|(?<=years)[’'](?=\s+experience)/gi, ''));
      const label = /\b(?:required|requires?|minimum|must have|at least)\b|^experience\s*[:=-]/i.test(content.length < 240 ? content : tenureClause);
      if (tenure.min !== null && section !== 'preferred' &&
          !/\b(?:is (?:an? )?(?:advantage|plus|bonus|preferred)|preferred|nice to have)\b/i.test(content)) {
        experience.push({
          text: tenureClause, min: tenure.min, max: tenure.max,
          mandatory: (label || section === 'required') && !/\btypically\b/i.test(content),
          professionalOnly: /\b(?:full[- ]time|professional|industry)\b/i.test(tenureClause),
        });
      }
    }
    if (section === 'responsibilities' && !isBullet && prose.length > 1) {
      for (const sentence of prose) {
        const duty = sentence[0].trim();
        if (!/^(?:roles (?:in this family )?|responsibilities include |you (?:will|can) )?(?:design|develop|build|execute|test|implement|support|maintain|integrate|deploy|collaborate|manage)\b|^responsibilities include\b/i.test(duty)) continue;
        const start = line.start + line.raw.indexOf(content) + sentence.index + sentence[0].indexOf(duty);
        responsibilityEvidence.push({ text: duty, start, end: start + duty.length, confidence: .8 });
      }
      continue;
    }

    if ((section === 'responsibilities' && (isBullet || /^(?:you will|design|build|develop|maintain|implement|collaborate|own|assist|work|support|learn|participate|contribute|help|create|write|test|debug|integrate|deploy|optimize|analyze|manage|handle|coordinate|review|document|setup|configure)\b/i.test(content)) || /^(?:you will|you(?:'|’)ll|responsible for|in this role,? you will)\b/i.test(content)) && content.length > 10) {
      if (content.includes(' – ') || content.includes(' - ')) {
        const subItems = content.split(/\s+[–—-]\s+/).map(s => s.trim()).filter(s => s.length > 10);
        if (subItems.length > 1) {
          for (const sub of subItems) {
            responsibilityEvidence.push({ text: sub, start: line.start, end: line.end, confidence: 1 });
          }
        } else {
          responsibilityEvidence.push({ text: content, start: line.start, end: line.end, confidence: 1 });
        }
      } else {
        responsibilityEvidence.push({ text: content, start: line.start, end: line.end, confidence: 1 });
      }
    }
    if (section === 'other' && /^(?:you (?:must|need to) have|we require|must have|required experience with)\b/i.test(content)) {
      pushGroups(content, true, .8, line.start, line.end);
    }
    if (section !== 'required' && section !== 'preferred') {
      tableActive = false;
      continue;
    }
    if (line.raw.includes('|')) {
      const cells = line.raw.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(cell => cell.trim());
      if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) continue;
      const preferredColumn = cells.findIndex(cell => /^(?:good.to.have|nice.to.have|preferred|desired|bonus|plus|extra credit)(?:\s+\w+)*$/i.test(cell));
      if (preferredColumn >= 0) { tablePreferredFrom = preferredColumn; tableActive = true; continue; }
      if (tableActive) {
        cells.forEach((cell, column) => pushGroups(cell, column < tablePreferredFrom, .9, line.start, line.end));
        continue;
      }
    } else {
      tableActive = false;
    }
    const parent = line.raw.match(/^(\s*)(?:[•\-*◦▪·●○■□▶►⁃–—✓✔➤➔]\s*|\d+[.)]\s+)/);
    const childLines: typeof lines = [];
    if (parent && /:\s*$/.test(content)) {
      const parentIndent = parent[1].length;
      for (let next = index + 1; next < lines.length; next++) {
        if (heading(lines[next].raw)) break;
        const child = lines[next].raw.match(/^(\s*)(?:[•\-*◦▪·●○■□▶►⁃–—✓✔➤➔]\s*|\d+[.)]\s+)/);
        if (!child || child[1].length <= parentIndent) break;
        childLines.push(lines[next]);
      }
    }
    const groupedContent = [content, ...childLines.map(child => child.raw.replace(bulletPattern, '').trim())].join('\n');
    const units = childLines.length ? [groupedContent] : groupedContent.split(/\s*;\s*|(?<=[.!?])\s+(?=[A-Z])/).filter(Boolean);
    for (const unit of units) {
      const optional = /\b(?:is|are|would be) (?:an? )?(?:plus|bonus|asset|advantage|preferred)\b|\b(?:nice|good) to have\b/i.test(unit);
      pushGroups(unit, section === 'required' && !optional, isBullet || inline ? 1 : .7, line.start, childLines.at(-1)?.end ?? line.end);
    }
    index += childLines.length;
  }
  if (!groups.length) {
    const skills = extractSkills(jdText);
    if (skills.length) groups.push({ allOf: skills, anyOf: [], required: true, confidence: .4, evidence: jdText, start: 0, end: jdText.length });
  }
  const requiredSkills = [...new Set(groups.filter(group => group.required).flatMap(group => [...group.allOf, ...group.anyOf]))];
  const preferredSkills = [...new Set(groups.filter(group => !group.required).flatMap(group => [...group.allOf, ...group.anyOf]))];
  const experienceEvidence = experience.find(item => item.mandatory) ?? experience[0];
  const years = experienceEvidence ?? { min: null, max: null };
  return { title, seniority, requiredSkills, preferredSkills, responsibilities: responsibilityEvidence.map(item => item.text),
    responsibilityEvidence, requirementGroups: groups, experienceEvidence, yearsExperience: years.min, minYears: years.min, maxYears: years.max,
    domainTerms: DOMAINS.filter(term => new RegExp(`(?<![a-z])${term}(?![a-z])`, 'i').test(jdText)), rawText: jdText };
}
export default parseJd;
