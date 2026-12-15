import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseJd } from '../modules/jd/jdParser.js';
import {
  fetchModelExtraction,
  mergeModelExtraction,
  parseJdWithOptionalModel,
} from '../modules/jd/jdModelExtractor.js';

const JD = 'Backend Engineer\nResponsibilities\n- Build REST APIs with Node.js.\nRequirements\n- PostgreSQL and Redis are required.\nNice to have: Kubernetes.';

function mockFetch(payload: unknown, status = 200) {
  return async () => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('jdModelExtractor gating and fallbacks', () => {
  test('disabled by default: never calls the service and matches parseJd', async () => {
    let called = false;
    const result = await parseJdWithOptionalModel(JD, {
      enabled: false,
      serviceUrl: 'http://127.0.0.1:9',
      fetchFn: async () => { called = true; throw new Error('must not be called'); },
    });
    expect(called).toBe(false);
    expect(result.requiredSkills).toEqual(parseJd(JD).requiredSkills);
    expect(result.responsibilities).toEqual(parseJd(JD).responsibilities);
  });

  test('unreachable service falls back to the heuristic parse', async () => {
    const result = await parseJdWithOptionalModel(JD, {
      enabled: true,
      serviceUrl: 'http://127.0.0.1:9',
      timeoutMs: 1000,
      fetchFn: async () => { throw new Error('ECONNREFUSED'); },
    });
    expect(result.requiredSkills).toEqual(parseJd(JD).requiredSkills);
  });

  test('non-200 (model unavailable) falls back', async () => {
    const result = await parseJdWithOptionalModel(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({ error: 'model_unavailable' }, 503),
    });
    expect(result.requiredSkills).toEqual(parseJd(JD).requiredSkills);
  });

  test('malformed payload falls back', async () => {
    const result = await parseJdWithOptionalModel(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({ requiredSkills: 'nope', responsibilities: 42 }),
    });
    expect(result.requiredSkills).toEqual(parseJd(JD).requiredSkills);
  });

  test('empty model result falls back instead of returning empty skills', async () => {
    const model = await fetchModelExtraction(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({ requiredSkills: [], preferredSkills: [], responsibilities: [] }),
    });
    expect(model).toBeNull();
  });
});

describe('jdModelExtractor merge', () => {
  test('valid model output merges as a deduped superset with validated offsets', async () => {
    const buildAt = JD.indexOf('Build REST APIs');
    const result = await parseJdWithOptionalModel(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({
        mode: 'scoped',
        requiredSkills: ['Node.js', 'GraphQL'],
        preferredSkills: ['Kubernetes'],
        responsibilities: ['Build REST APIs with Node.js.'],
        responsibilityEvidence: [
          { text: 'Build REST APIs with Node.js.', start: buildAt, end: buildAt + 28, confidence: 0.9 },
          { text: 'out of bounds evidence', start: 0, end: 999999, confidence: 0.9 },
        ],
        requirementGroups: [
          { allOf: ['GraphQL'], anyOf: [], required: true, confidence: 0.85, evidence: 'GraphQL', start: 10, end: 17 },
          { allOf: [], anyOf: [], required: true, confidence: 0.5, evidence: '', start: 0, end: 0 },
        ],
        yearsExperience: 3,
      }),
    });
    const base = parseJd(JD);
    for (const skill of base.requiredSkills) expect(result.requiredSkills).toContain(skill);
    expect(result.requiredSkills).toContain('GraphQL');
    expect(result.preferredSkills).toContain('Kubernetes');
    expect(result.preferredSkills).not.toContain('GraphQL');
    expect(result.responsibilities).toContain('Build REST APIs with Node.js.');
    const evidence = result.responsibilityEvidence ?? [];
    expect(evidence.every(item => item.start >= 0 && item.end > item.start && item.end <= JD.length)).toBe(true);
    expect(evidence.some(item => item.text === 'out of bounds evidence')).toBe(false);
    expect((result.requirementGroups ?? []).some(group => group.allOf.includes('GraphQL'))).toBe(true);
    expect(result.yearsExperience).toBe(base.yearsExperience ?? 3);
  });

  test('mergeModelExtraction keeps heuristic years when present', () => {
    const base = parseJd('Developer\n5+ years of experience with Java.');
    const merged = mergeModelExtraction(base, {
      requiredSkills: ['Java'], preferredSkills: [], responsibilities: [],
      responsibilityEvidence: [], requirementGroups: [], yearsExperience: 9,
    });
    expect(merged.yearsExperience).toBe(base.yearsExperience);
    expect(merged.requiredSkills).toContain('Java');
  });

  test('real HTTP round-trip against a local sidecar stub', async () => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { text?: string };
        expect(typeof parsed.text).toBe('string');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          mode: 'scoped', requiredSkills: ['Rust'], preferredSkills: [], responsibilities: ['Ship systems in Rust.'],
          responsibilityEvidence: [], requirementGroups: [], yearsExperience: null,
        }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const result = await parseJdWithOptionalModel(JD, { enabled: true, serviceUrl: `http://127.0.0.1:${port}` });
      expect(result.requiredSkills).toContain('Rust');
      expect(result.responsibilities).toContain('Ship systems in Rust.');
    } finally {
      server.close();
    }
  });
});
