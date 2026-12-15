import type { ResumeProfile } from '../parsing/resumeProfile.js';

const credential = /\b(?:undergraduate degree|graduate degree|degree|bachelor(?:'s)?|b\.?tech|b\.?sc|b\.?e\.?|bca|master(?:'s)?|m\.?tech|m\.?sc|m\.?s\.?|mba|mca|ph\.?d|doctorate)\b/i;

function level(text: string): number {
  if (/\b(?:ph\.?d|doctorate)\b/i.test(text)) return 3;
  if (/\b(?:master|m\.?tech|m\.?sc|m\.?s\.?|mba|mca|graduate degree)\b/i.test(text)) return 2;
  if (/\b(?:bachelor|b\.?tech|b\.?sc|b\.?e\.?|bca|undergraduate degree)\b/i.test(text)) return 1;
  return 0;
}

export function educationEligibility(description: string, education: Array<ResumeProfile['education'][number] & { status?: string }> = []) {
  const criterion = description.split(/[\n;!?]+|(?<=\.)\s+|(?<=\.)-/).find(clause => credential.test(clause)
    && !/\b(?:no (?:formal )?degree|degree (?:is )?not required|without a degree)\b/i.test(clause));
  if (!criterion) return { status: 'unspecified' as const, reason: 'Education criteria unavailable or unstated' };
  const requested = /\b(?:undergraduate degree|bachelor|b\.?tech|b\.?sc|b\.?e\.?|bca)\b/i.test(criterion) ? 1 : level(criterion);
  const mandatory = /\b(?:required|must (?:have|hold)|minimum|mandatory)\b/i.test(criterion);
  const alternative = /\b(?:equivalent|or (?:relevant |professional |work )?experience|preferred|nice to have|typically)\b/i.test(criterion);
  const acceptsCurrent = /\b(?:pursuing|in progress|current students?)\b/i.test(criterion);
  const field = criterion.match(/\b(?:degree|bachelor(?:'s)?|master(?:'s)?|b\.?tech|b\.?sc|mca)\s+(?:required\s+)?in\s+([a-z][a-z ,/-]*?)(?=\s+(?:is|required|preferred|mandatory|from)\b|[.)]|$)/i)?.[1];
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  const fields = field?.split(/\s+or\s+|[,/]/i).map(normalize).filter(Boolean) ?? [];
  const matchesField = (value: string) => fields.some(option => normalize(value).includes(option));
  const matches = education.some(entry =>
    (!requested || level(entry.degree ?? '') >= requested)
    && (acceptsCurrent || entry.completed === true || entry.status === 'completed')
    && (!fields.length || (entry.field && matchesField(entry.field))));
  if (matches) return { status: 'matches' as const, reason: 'Education aligns with the stated criterion' };
  // Unclear fields, equivalencies and missing candidate data need manual review.
  const known = education.length > 0 && education.every(entry => (entry.completed != null || entry.status === 'completed' || entry.status === 'in-progress') && level(entry.degree ?? '') > 0);
  const clearLevelConflict = known && education.every(entry => level(entry.degree ?? '') < requested || (!acceptsCurrent && (entry.completed === false || entry.status === 'in-progress')));
  const explicitFieldConflict = known && fields.length > 0 && education.every(entry => entry.field && !matchesField(entry.field))
    && !/\b(?:related|similar)\b/i.test(criterion);
  if (mandatory && !alternative && (clearLevelConflict || explicitFieldConflict)) {
    return { status: 'mismatch' as const, reason: 'Résumé conflicts with a mandatory education criterion' };
  }
  return { status: 'unverified' as const, reason: 'Education criterion needs verification' };
}
