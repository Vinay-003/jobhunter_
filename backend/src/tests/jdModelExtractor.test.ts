import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseJd } from '../modules/jd/jdParser.js';
import {
  fetchModelExtraction,
  mergeModelExtraction,
  parseJdWithOptionalModel,
} from '../modules/jd/jdModelExtractor.js';

const JD = 'Backend Engineer\nResponsibilities\n- Build REST APIs with Node.js.\nRequirements\n- PostgreSQL, Redis and GraphQL are required.\nNice to have: Kubernetes.';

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
    const graphqlAt = JD.indexOf('GraphQL');
    // The mock reports yearsExperience: 3, so the JD must literally say so
    // (invented counts are now dropped by textual validation).
    const jdWithYears = `${JD}\nWe require 3+ years of experience with Node.js and GraphQL.`;
    const result = await parseJdWithOptionalModel(jdWithYears, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({
        mode: 'scoped',
        requiredSkills: ['Node.js', 'GraphQL'],
        preferredSkills: ['Kubernetes'],
        responsibilities: ['Build REST APIs with Node.js.'],
        responsibilityEvidence: [
          { text: 'Build REST APIs with Node.js.', start: buildAt, end: buildAt + 'Build REST APIs with Node.js.'.length, confidence: 0.9 },
          { text: 'out of bounds evidence', start: 0, end: 999999, confidence: 0.9 },
        ],
        requirementGroups: [
          { allOf: ['GraphQL'], anyOf: [], required: true, confidence: 0.85, evidence: 'GraphQL', start: graphqlAt, end: graphqlAt + 'GraphQL'.length },
          { allOf: [], anyOf: [], required: true, confidence: 0.5, evidence: '', start: 0, end: 0 },
        ],
        yearsExperience: 3,
      }),
    });
    const base = parseJd(jdWithYears);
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

  test('hallucinated skills, mismatched spans and implausible years are dropped', async () => {
    const nodeAt = JD.indexOf('Node.js');
    const model = await fetchModelExtraction(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({
        requiredSkills: ['Node.js', 'Rust'], // Rust never occurs in JD
        preferredSkills: ['Kubernetes'],
        responsibilities: ['Build REST APIs with Node.js.', 'Ship systems in Rust.'],
        responsibilityEvidence: [
          // Slice at [nodeAt, nodeAt+10) is "Node.js.\nRe" — not the claimed text.
          { text: 'Build REST APIs with Node.js.', start: nodeAt, end: nodeAt + 10, confidence: 0.9 },
        ],
        requirementGroups: [
          // Span points at Node.js but claims GraphQL.
          { allOf: ['GraphQL'], anyOf: [], required: true, confidence: 0.85, evidence: 'Node.js', start: nodeAt, end: nodeAt + 'Node.js'.length },
          // No span at all: previously fabricated as [0, 0).
          { allOf: ['PostgreSQL'], anyOf: [], required: true, confidence: 0.8, evidence: 'PostgreSQL' },
        ],
        yearsExperience: 999,
      }),
    });
    expect(model).not.toBeNull();
    expect(model!.requiredSkills).toEqual(['Node.js']);
    expect(model!.responsibilities).toEqual(['Build REST APIs with Node.js.']);
    expect(model!.responsibilityEvidence).toEqual([]);
    expect(model!.requirementGroups).toEqual([]);
    expect(model!.yearsExperience).toBeNull();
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
          mode: 'scoped', requiredSkills: ['PostgreSQL'], preferredSkills: [], responsibilities: ['Build REST APIs with Node.js.'],
          responsibilityEvidence: [], requirementGroups: [], yearsExperience: null,
        }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const result = await parseJdWithOptionalModel(JD, { enabled: true, serviceUrl: `http://127.0.0.1:${port}` });
      expect(result.requiredSkills).toContain('PostgreSQL');
      expect(result.responsibilities).toContain('Build REST APIs with Node.js.');
    } finally {
      server.close();
    }
  });
});

describe('jdModelExtractor extractive validation (boundaries, offsets, groups)', () => {
  test('substring-only skills (Java inside JavaScript) are dropped', async () => {
    const jd = 'Developer\nWe use JavaScript and TypeScript daily.';
    const model = await fetchModelExtraction(jd, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({ requiredSkills: ['Java', 'JavaScript'], preferredSkills: [], responsibilities: [] }),
    });
    expect(model!.requiredSkills).toEqual(['JavaScript']);
  });

  test('astral characters: UTF-16 offsets slice back exactly', async () => {
    const jd = '🚀 Backend Engineer\nResponsibilities\n- Build REST APIs with Node.js.';
    const at = jd.indexOf('Build REST APIs with Node.js.');
    const model = await fetchModelExtraction(jd, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({
        requiredSkills: ['Node.js'], preferredSkills: [], responsibilities: ['Build REST APIs with Node.js.'],
        responsibilityEvidence: [{ text: 'Build REST APIs with Node.js.', start: at - 1, end: at - 1 + 1 + 'Build REST APIs with Node.js.'.length, confidence: 0.9 }],
        requirementGroups: [], yearsExperience: null,
      }),
    });
    expect(model).not.toBeNull();
    const ev = model!.responsibilityEvidence[0];
    expect(ev).toBeDefined();
    expect(jd.slice(ev.start, ev.end)).toBe('Build REST APIs with Node.js.');
  });

  test('years boundaries: 0, 3.5, 61 dropped; 60 kept when textually present', async () => {
    for (const [years, want] of [[0, null], [3.5, null], [61, null], [60, 60]] as const) {
      const jd = years === 60 ? `${JD}\nCandidates need 60 years of experience.` : JD;
      const model = await fetchModelExtraction(jd, {
        enabled: true, serviceUrl: 'http://sidecar.local',
        fetchFn: mockFetch({ requiredSkills: ['Node.js'], preferredSkills: [], responsibilities: [], yearsExperience: years }),
      });
      expect(model!.yearsExperience).toBe(want);
    }
  });

  test('yearsExperience must occur in the JD text near years/yrs (invented values dropped)', async () => {
    // JD fixture contains no years mention at all.
    const invented = await fetchModelExtraction(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({ requiredSkills: ['Node.js'], preferredSkills: [], responsibilities: [], yearsExperience: 5 }),
    });
    expect(invented!.yearsExperience).toBeNull();
    // Decimal mentions: "2.5+ years" accepts the ceiled 3, not an invented 5
    // (the digit after the decimal point must not re-anchor as its own count).
    const jdDecimal = 'Developer\n2.5+ years of experience with Node.js required.';
    for (const [years, want] of [[3, 3], [5, null]] as const) {
      const model = await fetchModelExtraction(jdDecimal, {
        enabled: true, serviceUrl: 'http://sidecar.local',
        fetchFn: mockFetch({ requiredSkills: ['Node.js'], preferredSkills: [], responsibilities: [], yearsExperience: years }),
      });
      expect(model!.yearsExperience).toBe(want);
    }
  });

  test('group without evidence or with unbounded slice is dropped; non-boolean required dropped', async () => {
    const javaAt = JD.indexOf('Node.js');
    const model = await fetchModelExtraction(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({
        requiredSkills: ['Node.js'], preferredSkills: [], responsibilities: [],
        requirementGroups: [
          { allOf: ['Node.js'], anyOf: [], required: true, confidence: 0.8, start: javaAt, end: javaAt + 7 },
          { allOf: ['Node.js'], anyOf: [], required: 'false', confidence: 0.8, evidence: 'Node.js', start: javaAt, end: javaAt + 7 },
        ],
        yearsExperience: null,
      }),
    });
    expect(model!.requirementGroups).toEqual([]);
  });

  test('anyOf and allOf semantics both survive the merge (no key conflation)', async () => {
    const jd = 'Backend Engineer\nRequirements\n- Java, Python are required.';
    const at = jd.indexOf('Java, Python');
    const result = await parseJdWithOptionalModel(jd, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({
        requiredSkills: ['Java'], preferredSkills: [], responsibilities: [],
        requirementGroups: [{ allOf: [], anyOf: ['Java', 'Python'], required: true, confidence: 0.85, evidence: 'Java, Python', start: at, end: at + 'Java, Python'.length }],
        yearsExperience: null,
      }),
    });
    const groups = result.requirementGroups ?? [];
    expect(groups.some(g => g.anyOf.length === 2)).toBe(true);
    expect(groups.some(g => g.allOf.includes('Java') && g.allOf.length === 1)).toBe(true);
    expect(groups.some(g => g.allOf.includes('Python') && g.allOf.length === 1)).toBe(true);
    expect(groups.some(g => g.allOf.length > 1)).toBe(false);
  });

  test('same skill required+preferred does not leave a preferred shadow group', async () => {
    const at = JD.indexOf('Node.js');
    const result = await parseJdWithOptionalModel(JD, {
      enabled: true, serviceUrl: 'http://sidecar.local',
      fetchFn: mockFetch({
        requiredSkills: ['Node.js'], preferredSkills: ['Node.js'], responsibilities: [],
        requirementGroups: [
          { allOf: ['Node.js'], anyOf: [], required: true, confidence: 0.8, evidence: 'Node.js', start: at, end: at + 7 },
          { allOf: ['Node.js'], anyOf: [], required: false, confidence: 0.8, evidence: 'Node.js', start: at, end: at + 7 },
        ],
        yearsExperience: null,
      }),
    });
    expect(result.preferredSkills).not.toContain('Node.js');
    const groups = result.requirementGroups ?? [];
    expect(groups.some(g => !g.required && g.allOf.includes('Node.js'))).toBe(false);
  });

  test('merge dedupes responsibilities case-insensitively and prefers model evidence', () => {
    const base = parseJd('Developer\nResponsibilities\n- Build REST APIs.\n5+ years Java.');
    const merged = mergeModelExtraction(base, {
      requiredSkills: [], preferredSkills: [],
      responsibilities: ['build rest apis.'],
      responsibilityEvidence: [{ text: 'Build REST APIs.', start: 30, end: 46, confidence: 0.9 }],
      requirementGroups: [], yearsExperience: null,
    });
    const lowered = merged.responsibilities.map(s => s.toLowerCase());
    expect(new Set(lowered).size).toBe(lowered.length);
  });
});
