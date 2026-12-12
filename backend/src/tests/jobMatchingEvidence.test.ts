import { expect, test } from 'bun:test';
import { rankJobsBatch } from '../modules/jobs/ranking.js';
import { parseJd } from '../modules/jd/jdParser.js';
import type { ResumeProfile } from '../modules/parsing/resumeProfile.js';
import type { NormalizedJob } from '../providers/jobs/JobProvider.js';

const profile = {
  skills: ['Java', 'AWS', 'PostgreSQL', 'Node.js'],
  skillsNormalized: ['Java', 'AWS', 'PostgreSQL', 'Node.js'],
  declaredSkills: ['Java', 'Node.js'],
  demonstratedSkills: ['AWS', 'PostgreSQL'],
  experience: [
    { title: 'Software Development Intern', kind: 'internship', description: 'Integrated reporting pipelines for storefront analytics.' },
    { title: 'Software Engineering Project', kind: 'project', description: 'Built Node.js REST APIs backed by PostgreSQL on AWS.' },
  ],
  education: [], projects: [], seniority: 'intern', employmentYears: 0, totalExperienceYears: 0.33,
} as unknown as ResumeProfile;

const job = (description: string): NormalizedJob => ({
  title: 'Java Backend Engineer', description, descriptionQuality: 'full', company: 'Fixture',
  externalId: 'fixture', source: 'fixture', location: 'Bangalore, Karnataka', url: null,
});
const sameVector = {
  embed: async ({ texts }: { texts: string[] }) => ({
    vectors: texts.map(() => [1, 0]), modelId: 'misleading-similarity-fixture', dimension: 2,
  }),
};

test('similarity does not prove Java microservices, documentation or release automation', async () => {
  const [result] = await rankJobsBatch(profile, [job(`Responsibilities:
- Develop Java-based APIs and microservices.
- Create and maintain software documentation.
- Maintain automated deployment environments.
- Build Node.js REST APIs backed by PostgreSQL.
Technical Requirements:
- Java and AWS S3.
- MuleSoft.
- PostgreSQL.`)], { embeddingProvider: sameVector, preferences: { locations: ['India'] } });
  expect(result.scoreDetails?.responsibilityMatches.map(item => item.supported)).toEqual([false, false, false, true]);
  expect(result.breakdown.responsibilitySemantic).toBe(6);
  expect(result.matchedSkills).toContain('Java');
  expect(result.missingSkills).toEqual(expect.arrayContaining(['AWS S3', 'MuleSoft']));
  expect(result.scoreDetails?.skillEvidence).toContainEqual({ skill: 'Java', source: 'declared' });
});

test('a description with no responsibilities cannot earn responsibility points', async () => {
  const [result] = await rankJobsBatch(profile, [job('A backend engineering vacancy with Python and AWS in a software platform and a broad product overview.')], { embeddingProvider: sameVector });
  expect(result.breakdown.responsibilitySemantic).toBe(0);
  expect(result.scoreDetails?.responsibilityMatches).toEqual([]);
});

test('recognizes spaced plus and industry experience without assuming a level', async () => {
  const description = 'B.Tech in Computer Science with 3 + years of relevant industry experience in SaaS.';
  expect(parseJd(description).minYears).toBe(3);
  const [result] = await rankJobsBatch(profile, [job(description)], { embeddingProvider: sameVector });
  expect(result.breakdown.seniority).toBe(0);
  expect(result.scoreDetails?.components.find(c => c.key === 'seniority')?.reason).toContain('3+');
});
