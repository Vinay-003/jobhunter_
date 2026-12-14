import { dutyRankingAdjustment } from '../modules/jobs/ranking.js';
import { expect, test } from 'bun:test';
import { responsibilityMatches, responsibilityPoints } from '../modules/matching/responsibilityEvidence.js';

test('the same action without the required technology provides no evidence', () => {
  const [match] = responsibilityMatches(
    ['Build Java APIs using microservices'],
    ['Built Java APIs using FastAPI', 'Built JavaScript APIs using microservices'],
    () => 1,
  );
  expect(match).toMatchObject({ supported: false, evidence: null, rawCosine: 0 });
});

test('one applicable bullet can support separate duties when it contains evidence for both', () => {
  const text = 'Built PostgreSQL reporting pipelines and tested PostgreSQL queries.';
  const rows = responsibilityMatches(
    ['Build PostgreSQL reporting pipelines.', 'Test PostgreSQL queries.', ' test PostgreSQL queries  ', ''],
    [text, text, ''],
    () => .63,
  );
  expect(rows.map(r => [r.supported, r.rawCosine, r.evidence])).toEqual([[true,.63,text],[true,.63,text]]);
  expect(responsibilityPoints(rows)).toBe(25);
  expect(responsibilityPoints([])).toBe(0);
});

test('prefer specific overlapping evidence over a higher cosine on generic evidence', () => {
  const strong = 'Created forecasting pipelines for inventory replenishment';
  const weak = 'Built inventory alerts';
  const [row] = responsibilityMatches(['Create inventory forecasting pipelines'], [weak, strong], text => text === weak ? .95 : .65);
  expect(row.evidence).toBe(strong);
  expect(row.rawCosine).toBe(.65);
});

test('one shared detail needs corroboration and a different action still fails', () => {
  const [exact, weak, unrelated] = responsibilityMatches(
    ['Build invoice alerts', 'Build inventory forecasts', 'Document invoice alerts'],
    ['Built invoice alerts', 'Built inventory tracking'],
    () => null,
  );
  expect(exact).toMatchObject({ supported: true, rawCosine: 0 });
  expect(weak.supported).toBe(false);
  expect(unrelated.supported).toBe(false);
  expect(responsibilityPoints([exact, weak, unrelated])).toBe(8);
});


test('strong similarity plus a generic word does not show error recovery', () => {
  const [row] = responsibilityMatches(
    ['Build error recovery with retries, skips, alerts or pauses depending on failure mode.'],
    ['Built a web app with three language modes.'],
    () => .99,
  );
  expect(row.supported).toBe(false);
});


test('data pipelines cannot stand in for computer vision model deployment', () => {
  const [row] = responsibilityMatches(
    ['Integrate computer vision and deep learning inference models into production backend pipelines.'],
    ['Integrated reporting pipelines into production backend applications.'],
    () => .93,
  );
  expect(row.supported).toBe(false);
});


test('front-to-back web development matches demonstrated frontend and backend project work', () => {
  const [row] = responsibilityMatches(
    ['Build robust web applications from front to back.'],
    ['Built and deployed a resume analysis web application on Render with React/Express and Supabase PostgreSQL.'],
    () => .54,
  );
  expect(row.supported).toBe(true);
  expect(responsibilityPoints([row])).toBe(25);
});

test('API and database integration receives partial credit when the same bullet lacks pipelines', () => {
  const [row] = responsibilityMatches(
    ['Design and implementation of the APIs, databases and data pipelines.'],
    ['Implemented REST APIs using Node.js and persisted transactions in PostgreSQL.'],
    () => .56,
  );
  expect(row.supported).toBe(false);
  expect(row.partial).toBe(true);
  expect(row.evidence).toContain('PostgreSQL');
  expect(responsibilityPoints([row])).toBe(13);
});

test('a built FastAPI and MongoDB application supports part of an API, database and pipeline duty', () => {
  const [row] = responsibilityMatches(
    ['Design and implementation of the APIs, databases and data pipelines.'],
    ['Built a FastAPI/MongoDB application for ad generation.', 'Integrated source data into reporting pipelines.'],
    () => .5,
  );
  expect(row.partial).toBe(true);
  expect(row.supported).toBe(false);
  expect(row.evidence).toContain('FastAPI');
});

test('named tooling still needs evidence and web work is not embedded development', () => {
  const [embedded, tools, fullStack] = responsibilityMatches(
    ['Develop embedded web applications using React.', 'Integrate automations using UiPath with APIs and databases.', 'Build robust web applications from front to back.'],
    ['Built React web applications and integrated Express REST APIs backed by PostgreSQL.','Built a React web application.'],
    () => .99,
  );
  expect(embedded.evidence).toBeNull();
  expect(tools.evidence).toBeNull();
  expect(fullStack.evidence).not.toBeNull();
});

test('a frontend-only project cannot get full credit for a front-to-back duty', () => {
  const [row] = responsibilityMatches(
    ['Build web applications from front to back.'],
    ['Built web applications and React interfaces.'],
    () => .99,
  );
  expect(row.evidence).toBeNull();
});


test('auth and persistence evidence cannot cover messaging or caching', () => {
  const [row] = responsibilityMatches(
    ['Build components for authentication, authorization, databases, messaging and caching.'],
    ['Implemented JWT authentication, role-based authorization, and PostgreSQL persistence.'],
    () => .98,
  );
  expect(row.partial).toBe(true);
  expect(row.supported).toBe(false);
});

test('supported duties can move a close match above a listing with unverified duties', () => {
  const [match] = responsibilityMatches(['Build REST APIs backed by PostgreSQL.'], ['Built REST APIs backed by PostgreSQL.'], () => .9);
  expect(match.supported).toBe(true);
  expect(50 - dutyRankingAdjustment([match])).toBeGreaterThan(59 - dutyRankingAdjustment([]));
  expect(dutyRankingAdjustment([{ ...match, supported: false, partial: true }])).toBe(0);
  expect(dutyRankingAdjustment([{ ...match, supported: false }])).toBe(8);
});
