import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const files = [
  'modules/jobs/ranking.ts',
  'modules/jobs/eligibility.ts',
  'modules/jobs/geography.ts',
  'modules/jobs/seniority.ts',
  'modules/jd/jdParser.ts',
  'modules/jd/matcher.ts',
  'modules/matching/evidenceBuilder.ts',
  'modules/matching/responsibilityEvidence.ts',
  'modules/parsing/skillExtractor.ts',
  'modules/parsing/skillNormalizer.ts',
  'providers/embeddings/embeddingCache.ts',
  'providers/jobs/retrievalExecutor.ts',
  'providers/jobs/retrievalPlan.ts',
  'services/recommendationPersistence.ts',
].map(path => resolve('src', path).split(sep).join('/'));

const text = readFileSync(process.argv[2] ?? '../coverage/backend-unit/lcov.info', 'utf8');
const entries = new Map();
for (const record of text.split('end_of_record')) {
  const source = record.match(/^SF:(.+)$/m)?.[1];
  const lines = Number(record.match(/^LF:(\d+)$/m)?.[1]);
  const covered = Number(record.match(/^LH:(\d+)$/m)?.[1]);
  if (source && lines && Number.isFinite(covered)) entries.set(resolve(source).split(sep).join('/'), { lines, covered });
}

let lines = 0;
let covered = 0;
for (const path of files) {
  const file = entries.get(path);
  if (!file) throw new Error(`No coverage data for ${path}`);
  lines += file.lines;
  covered += file.covered;
  console.log(`${path.split('/src/').at(-1)} ${file.covered}/${file.lines}`);
}
const percent = 100 * covered / lines;
const all = [...entries.values()].reduce((totals, file) => ({
  lines: totals.lines + file.lines,
  covered: totals.covered + file.covered,
}), { lines: 0, covered: 0 });
console.log(`Matching code: ${covered}/${lines} (${percent.toFixed(2)}% line coverage)`);
console.log(`All instrumented backend code: ${all.covered}/${all.lines} (${(100 * all.covered / all.lines).toFixed(2)}%)`);
if (percent <= 90) process.exitCode = 1;
