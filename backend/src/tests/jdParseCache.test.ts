import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { jdParseCacheKey, parseJdCached, JD_EXTRACTOR_VERSION } from '../modules/jd/jdParseCache.js';
import { rankJobsBatch } from '../modules/jobs/ranking.js';
import { parseJd } from '../modules/jd/jdParser.js';
import type { ResumeProfile } from '../modules/parsing/resumeProfile.js';
import type { NormalizedJob } from '../providers/jobs/JobProvider.js';

const JD = 'Backend Engineer\nResponsibilities\n- Build REST APIs with Node.js.\nRequirements\n- PostgreSQL and Redis are required.';

function fakeDb() {
  const store = new Map<string, unknown>();
  const queries: string[] = [];
  return {
    store,
    queries,
    async query(sql: string, params: unknown[]) {
      queries.push(sql);
      if (sql.startsWith('SELECT')) {
        const key = `${params[0]}|${params[1]}`;
        return { rows: store.has(key) ? [{ parsed_json: store.get(key) }] : [] };
      }
      if (sql.startsWith('INSERT')) {
        store.set(`${params[0]}|${params[1]}`, JSON.parse(String(params[2])));
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

function modelFetch(counter: { calls: number }) {
  return async () => {
    counter.calls += 1;
    return new Response(JSON.stringify({
      requiredSkills: ['GraphQL'], preferredSkills: [], responsibilities: [],
      responsibilityEvidence: [], requirementGroups: [], yearsExperience: null,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}

describe('parseJdCached', () => {
  test('model result is cached by content hash; second call is a cache hit', async () => {
    const db = fakeDb();
    const counter = { calls: 0 };
    const jd = `${JD}\nWe also value GraphQL experience.`;
    const opts = { enabled: true, serviceUrl: 'http://sidecar.local', fetchFn: modelFetch(counter), db };
    const first = await parseJdCached(jd, opts);
    expect(first.source).toBe('model');
    expect(first.parsed.requiredSkills).toContain('GraphQL');
    const second = await parseJdCached(jd, opts);
    expect(second.source).toBe('cache');
    expect(counter.calls).toBe(1);
    expect(db.store.has(`${jdParseCacheKey(jd)}|${JD_EXTRACTOR_VERSION}`)).toBe(true);
  });

  test('heuristic fallback is never cached', async () => {
    const db = fakeDb();
    const result = await parseJdCached(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: async () => { throw new Error('down'); }, db,
    });
    expect(result.source).toBe('heuristic');
    expect(db.store.size).toBe(0);
    expect(result.parsed.requiredSkills).toEqual(parseJd(JD).requiredSkills);
  });

  test('missing cache table (pre-migration) fails open to a fresh parse', async () => {
    const db = {
      async query() { throw new Error('relation "jd_parse_cache" does not exist'); },
    };
    const counter = { calls: 0 };
    const jd = `${JD}\nWe also value GraphQL experience.`;
    const result = await parseJdCached(jd, {
      enabled: true, serviceUrl: 'http://sidecar.local', fetchFn: modelFetch(counter), db,
    });
    expect(result.source).toBe('model');
    expect(result.parsed.requiredSkills).toContain('GraphQL');
  });

  test('disabled extractor never calls the service and reports heuristic', async () => {
    let called = false;
    const result = await parseJdCached(JD, {
      enabled: false, serviceUrl: 'http://127.0.0.1:9',
      fetchFn: async () => { called = true; throw new Error('must not be called'); },
      db: fakeDb(),
    });
    expect(called).toBe(false);
    expect(result.source).toBe('heuristic');
  });

  test('disabled extractor does not serve a populated cache', async () => {
    const db = fakeDb();
    const counter = { calls: 0 };
    const jd = `${JD}\nWe also value GraphQL experience.`;
    const warm = await parseJdCached(jd, {
      enabled: true, serviceUrl: 'http://sidecar.local', fetchFn: modelFetch(counter), db,
    });
    expect(warm.source).toBe('model');
    const result = await parseJdCached(jd, {
      enabled: false, serviceUrl: 'http://127.0.0.1:9',
      fetchFn: async () => { throw new Error('must not be called'); }, db,
    });
    expect(result.source).toBe('heuristic');
    expect(result.parsed.requiredSkills).toEqual(parseJd(jd).requiredSkills);
  });

  test('stored cache payload excludes the full JD text (rawText)', async () => {
    const db = fakeDb();
    const counter = { calls: 0 };
    const jd = `${JD}\nWe also value GraphQL experience.`;
    await parseJdCached(jd, {
      enabled: true, serviceUrl: 'http://sidecar.local', fetchFn: modelFetch(counter), db,
    });
    const stored = db.store.get(`${jdParseCacheKey(jd)}|${JD_EXTRACTOR_VERSION}`) as Record<string, unknown>;
    expect(stored).toBeDefined();
    expect(stored.rawText).toBeUndefined();
  });

  test('malformed cached rows are treated as a miss, never trusted', async () => {
    for (const poison of [
      [],
      { requiredSkills: [123], preferredSkills: [], responsibilities: [], domainTerms: [] },
      { requiredSkills: ['GraphQL'], preferredSkills: [], responsibilities: 'nope', domainTerms: [] },
    ]) {
      const db = fakeDb();
      const counter = { calls: 0 };
      const jd = `${JD}\nWe also value GraphQL experience.`;
      db.store.set(`${jdParseCacheKey(jd)}|${JD_EXTRACTOR_VERSION}`, poison);
      const result = await parseJdCached(jd, {
        enabled: true, serviceUrl: 'http://sidecar.local', fetchFn: modelFetch(counter), db,
      });
      expect(result.source).toBe('model');
      expect(result.parsed.requiredSkills).toContain('GraphQL');
      expect(result.parsed.responsibilities.every((r) => typeof r === 'string')).toBe(true);
    }
  });

  test('cache hits restore rawText from the input text, not the stored row', async () => {
    const db = fakeDb();
    const jd = `${JD}\nWe also value GraphQL experience.`;
    db.store.set(`${jdParseCacheKey(jd)}|${JD_EXTRACTOR_VERSION}`, {
      title: null, seniority: null, requiredSkills: ['GraphQL'], preferredSkills: [],
      responsibilities: [], yearsExperience: null, minYears: null, maxYears: null,
      requirementGroups: [], responsibilityEvidence: [], domainTerms: [], rawText: 'SOMEONE ELSES TEXT',
    });
    const counter = { calls: 0 };
    const result = await parseJdCached(jd, {
      enabled: true, serviceUrl: 'http://sidecar.local', fetchFn: modelFetch(counter), db,
    });
    expect(result.source).toBe('cache');
    expect(counter.calls).toBe(0);
    expect(result.parsed.rawText).toBe(jd);
  });
});

function readMigration(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../migrations/${name}`, import.meta.url)), 'utf8');
}

function expectClientAccessRestricted(sql: string) {
  const flat = sql.replace(/\s+/g, ' ');
  // RLS enabled on the table (Supabase exposes public tables via the Data API).
  expect(flat).toMatch(/alter\s+table\s+(?:public\.)?jd_parse_cache\s+enable\s+row\s+level\s+security/i);
  // PUBLIC revoked.
  expect(flat).toMatch(/revoke\s+all[^;]*jd_parse_cache[^;]*from\s+public\b/i);
  // anon + authenticated revoked, either directly or via the 013/014-style
  // DO-loop over ARRAY['anon','authenticated'] with a %I role placeholder.
  expect(flat).toContain('anon');
  expect(flat).toContain('authenticated');
  expect(flat).toMatch(/revoke\s+all[^;]*jd_parse_cache[^;]*from\s+(?:%i|anon\b|authenticated\b)/i);
  // Nothing re-grants client roles access.
  expect(flat).not.toMatch(/grant[^;]*\bto\s+(?:public|anon|authenticated)\b/i);
}

describe('jd_parse_cache migration access restrictions', () => {
  test('migration 016 enables RLS and revokes PUBLIC/anon/authenticated', () => {
    const sql = readMigration('016_jd_parse_cache.sql');
    expect(sql).toMatch(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?jd_parse_cache/i);
    expectClientAccessRestricted(sql);
  });

  test('migration 017 re-applies the restrictions for DBs that ran the original 016', () => {
    // migrate.ts skips already-applied versions, so editing 016 alone cannot
    // remediate a database where the unrestricted 016 already ran.
    expectClientAccessRestricted(readMigration('017_restrict_jd_parse_cache_access.sql'));
  });
});

describe('ranking parsedJdByIndex seam', () => {
  const profile = {
    skills: ['Java', 'AWS', 'PostgreSQL', 'Node.js'],
    skillsNormalized: ['Java', 'AWS', 'PostgreSQL', 'Node.js'],
    declaredSkills: ['Java', 'Node.js'],
    demonstratedSkills: ['AWS', 'PostgreSQL'],
    experience: [
      { title: 'Software Engineering Project', kind: 'project', description: 'Built Node.js REST APIs backed by PostgreSQL on AWS.' },
    ],
    education: [], projects: [], seniority: 'mid', employmentYears: 3, totalExperienceYears: 3,
  } as unknown as ResumeProfile;

  const job: NormalizedJob = {
    title: 'Java Backend Engineer', description: 'A backend engineering vacancy.', descriptionQuality: 'full',
    company: 'Fixture', externalId: 'fixture', source: 'fixture', location: 'Bangalore, Karnataka', url: null,
  };
  const sameVector = {
    embed: async ({ texts }: { texts: string[] }) => ({
      vectors: texts.map(() => [1, 0]), modelId: 'seam-fixture', dimension: 2,
    }),
  };

  test('override parse changes the structured score; absence keeps heuristic behavior', async () => {
    const [base] = await rankJobsBatch(profile, [job], { embeddingProvider: sameVector });
    const rich = parseJd('Job title: Java Backend Engineer\nTechnical Requirements:\n- Java and PostgreSQL required.\n- AWS required.');
    const [withOverride] = await rankJobsBatch(profile, [job], {
      embeddingProvider: sameVector, parsedJdByIndex: [rich],
    });
    // Structured required-skill coverage jumps when the override parse
    // carries requirement groups (total fitScore is capped by other
    // adjustments, so assert on the component that the seam feeds).
    expect(withOverride.breakdown.requiredSkill).toBeGreaterThan(base.breakdown.requiredSkill);
    expect(withOverride.matchedSkills).toEqual(expect.arrayContaining(['Java', 'PostgreSQL', 'AWS']));
    expect(base.matchedSkills).not.toContain('PostgreSQL');
  });

  test('length-mismatched parsedJdByIndex is ignored entirely (no cross-job misalignment)', async () => {
    const job2: NormalizedJob = { ...job, externalId: 'fixture-2' };
    const base = await rankJobsBatch(profile, [job, job2], { embeddingProvider: sameVector });
    const rich = parseJd('Job title: Java Backend Engineer\nTechnical Requirements:\n- Java and PostgreSQL required.\n- AWS required.');
    // One override for two jobs: applying it to job[0] would silently use a
    // parse that may belong to a different job. The whole seam must be off.
    const mismatched = await rankJobsBatch(profile, [job, job2], {
      embeddingProvider: sameVector, parsedJdByIndex: [rich],
    });
    expect(mismatched.map((r) => r.fitScore)).toEqual(base.map((r) => r.fitScore));
    expect(mismatched[0].matchedSkills).not.toContain('PostgreSQL');
  });

  test('undefined override entries fall back to the heuristic parse', async () => {
    const [base] = await rankJobsBatch(profile, [job], { embeddingProvider: sameVector });
    const [withUndef] = await rankJobsBatch(profile, [job], {
      embeddingProvider: sameVector, parsedJdByIndex: [undefined],
    });
    expect(withUndef.fitScore).toBe(base.fitScore);
  });
});
