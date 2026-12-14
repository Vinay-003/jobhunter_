import { expect, test } from 'bun:test';
import request from 'supertest';

test.skipIf(process.env.JOB_MATCHING_INTEGRATION !== '1')('uploaded PDFs produce résumé-specific persisted recommendations and evidence', async () => {
  // Refuse to run write tests unless the disposable database was explicitly selected.
  const dsn = new URL(process.env.PG_DATABASE_STRING ?? '');
  if (process.env.NODE_ENV !== 'test' || !['127.0.0.1', 'localhost'].includes(dsn.hostname) ||
      dsn.pathname !== '/jobhunter_matching_test') throw new Error('Use the disposable matching test database');
  Object.assign(process.env, {
    EMBEDDING_PROVIDER: 'mock', JOB_PROVIDERS: 'jooble', EMAIL_PROVIDER: 'mock',
    SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', MERCURY_API_KEY: '', INCEPTION_API_KEY: '', APINEX_API_KEY: '',
  });
  const [{ default: app }, { default: pool }, { generateResumePdf }, { sentEmailHistory }, { JoobleProvider }, { processRecommendationRuns }] = await Promise.all([
    import('../../src/server.js'), import('../../src/config/database.js'),
    import('../../src/modules/pdf/pdfGenerator.js'), import('../../src/utils/sendEmail.js'),
    import('../../src/providers/jobs/JoobleProvider.js'), import('../../src/routes/v1/recommendations.js'),
  ]);
  const fixtures = [
    { title: 'Backend Engineer', skills: ['Python', 'FastAPI', 'PostgreSQL'], task: 'Build Python REST APIs with FastAPI and optimize PostgreSQL queries.' },
    { title: 'Data Scientist', skills: ['Python', 'SQL', 'LightGBM'], task: 'Train LightGBM forecasting models with time series cross-validation.' },
  ];
  const tag = crypto.randomUUID();
  const outOfScope = [
    { location: 'Paris', workMode: 'hybrid' },
    { location: 'Remote', workMode: 'remote' },
    { location: 'Worldwide', workMode: 'remote', restriction: 'EU residents only.' },
  ];
  const searchResult = JoobleProvider.prototype.searchResult;
  JoobleProvider.prototype.searchResult = async () => ({
    status: 'ok', jobs: [...fixtures, ...outOfScope.map(() => fixtures[0])].map((fixture, index) => ({
      externalId: `${tag}-${index}`, title: fixture.title, company: 'Matching Integration Fixture',
      source: 'jooble', location: outOfScope[index - fixtures.length]?.location ?? (index === 1 ? 'Remote - India' : 'Bengaluru, IN'), postedAt: new Date().toISOString(),
      workMode: outOfScope[index - fixtures.length]?.workMode ?? (index === 1 ? 'remote' : 'hybrid'), url: null, descriptionQuality: 'full',
      description: `Required Skills:\n${fixture.skills.map(skill => `- ${skill}`).join('\n')}\nResponsibilities:\n- ${fixture.task}\n- Maintain Kubernetes deployment clusters.
${outOfScope[index - fixtures.length]?.restriction ?? ''}`,
    })),
  });
  const account = { display_name: 'Synthetic Fixture', email: `${tag}@example.test`, password: 'SyntheticOnlyPassword42' };
  const agent = request.agent(app);
  const root = '/api/v1';
  const csrfResponse = await agent.get(`${root}/csrf`).expect(200);
  const csrf = csrfResponse.body.csrfToken;
  const ids: string[] = [];
  try {
    await agent.post(`${root}/auth/signup`).set('X-CSRF-Token', csrf).send(account).expect(201);
    const otp = sentEmailHistory.find(item => item.to === account.email)?.text.match(/\b\d{6}\b/)?.[0];
    expect(otp).toBeDefined();
    await agent.post(`${root}/auth/verify-otp`).set('X-CSRF-Token', csrf).send({ email: account.email, otp, password: account.password }).expect(200);
    for (const fixture of fixtures) {
      const pdf = await generateResumePdf({
        contactInfo: { name: 'Synthetic Fixture', email: account.email, title: fixture.title },
        summary: fixture.task, skills: [{ category: 'Languages and tools', skills: fixture.skills }],
        experience: [{ title: fixture.title, company: 'Fixture', date: '2022 - 2025', bullets: [fixture.task] }],
        projects: [], education: [],
      });
      const uploaded = await agent.post(`${root}/resumes`).set('X-CSRF-Token', csrf)
        .attach('resume', pdf, `${fixture.title}.pdf`).expect(200);
      ids.push(uploaded.body.resume.id);
    }
    const search = (resumeId: string, idempotencyKey?: string) => agent.post(`${root}/recommendation-runs`)
      .set('X-CSRF-Token', csrf).send({ resumeId, locations: ['India'], includeUnknownLocations: true, targetRoles: fixtures.map(item => item.title), idempotencyKey });
    await search(crypto.randomUUID()).expect(404);
    const idempotencyKey = crypto.randomUUID();
    for (const [index, resumeId] of ids.entries()) {
      const created = await search(resumeId, index === 0 ? idempotencyKey : undefined).expect(202);
      const url = `${root}/recommendation-runs/${created.body.runId}`;
      let state;
      for (let attempt = 0; attempt < 100; attempt++) {
        await processRecommendationRuns();
        state = (await agent.get(url).expect(200)).body.run;
        if (state.status !== 'running') break;
        await Bun.sleep(50);
      }
      expect(state?.status).toBe('completed');
      expect(state?.resume_id).toBe(resumeId);
      expect(state?.attempts).toBe(1);
      expect(state?.returned_count).toBe(2);
      const page = (await agent.get(`${url}/results?limit=1`).expect(200)).body;
      const match = page.results[0];
      expect(match.title).toBe(fixtures[index].title);
      expect(match.matchedSkills).toEqual(expect.arrayContaining(fixtures[index].skills));
      expect(match.scoreDetails.responsibilityMatches.map((entry: { supported: boolean }) => entry.supported)).toEqual([true, false]);
      expect(match.breakdown.responsibilitySemantic).toBe(13);
      const subtotal = match.scoreDetails.components.reduce((sum: number, entry: { points: number }) => sum + entry.points, 0);
      expect(Number(match.fitScore)).toBe(Math.min(match.scoreDetails.scoreCap ?? 100, Math.max(0, subtotal - match.scoreDetails.seniorityPenalty)));
      expect(page.nextOffset).toBe(1);
      expect((await agent.get(`${url}/results?limit=1&offset=1`).expect(200)).body.results[0].title)
        .toBe(fixtures[1 - index].title);
      await request(app).get(`${url}/results`).expect(401);
    }
    await search(ids[1], idempotencyKey).expect(409);
  } finally {
    for (const id of ids) await agent.delete(`${root}/resumes/${id}`).set('X-CSRF-Token', csrf);
    await pool.query('DELETE FROM users WHERE email=$1', [account.email]);
    await pool.query('DELETE FROM jobs WHERE external_id = ANY($1::text[])', [Array.from({ length: fixtures.length + outOfScope.length }, (_, i) => `${tag}-${i}`)]);
    JoobleProvider.prototype.searchResult = searchResult;
    await pool.end();
  }
}, 60000);
