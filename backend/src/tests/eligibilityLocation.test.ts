import { describe, expect, it } from 'bun:test';
import { eligibleJob } from '../modules/jobs/eligibility.js';

const prefs = { targetRoles: [], locations: ['India'], workModes: [], emphasizedSkills: [], excludedRoles: [], seniority: [] };
const job = (location: string) => ({ title: 'Junior Software Engineer', location, description: '', workMode: null, source: 'test', externalId: location } as any);

describe('job location eligibility', () => {
  it('excludes US city/state listings from an India search', () => {
    expect(eligibleJob(job('Minneapolis, MN'), 'junior', prefs).status).toBe('ineligible');
  });

  it('keeps Indian listings eligible', () => {
    expect(eligibleJob(job('Noida, Uttar Pradesh, India'), 'junior', prefs).status).toBe('eligible');
  });
});


describe('India-only searches require geographic evidence', () => {
  const permissive = { ...prefs, includeUnknownLocations: true };
  const result = (location: string, workMode: string | null = null, description = '') =>
    eligibleJob({ ...job(location), workMode, description }, 'junior', permissive).status;

  it('excludes foreign and unverified places even with the unknown-location option enabled', () => {
    for (const place of ['Paris', 'Paris, France', 'Lausanne', 'London', '', 'Remote']) {
      expect(result(place)).toBe('ineligible');
    }
  });

  it('keeps verified Indian workplaces and remote listings with India eligibility', () => {
    for (const place of ['Bengaluru, IN', 'Ahmedabad, Gujarat', 'India', 'Remote - India']) {
      expect(result(place)).toBe('eligible');
    }
    expect(result('Worldwide', 'remote')).toBe('eligible');
    expect(result('Paris', 'remote', 'Applications are open to candidates based in India.')).toBe('eligible');
    expect(result('Remote', null, 'This role is fully remote and open to applicants worldwide.')).toBe('eligible');
  });

  it('distinguishes worldwide hiring from company reach and respects exclusions', () => {
    expect(result('Paris', 'onsite', 'Our platform serves customers worldwide.')).toBe('ineligible');
    expect(result('Worldwide', 'remote', 'We work worldwide. Applicants from India are not eligible.')).toBe('ineligible');
    expect(result('Remote', 'remote', 'We serve customers in India. Only applicants based in France may apply.')).toBe('ineligible');
    expect(result('Worldwide', 'remote', 'This role is open to EU residents only.')).toBe('ineligible');
    expect(result('Remote', 'remote', 'We have a global team and an office in India.')).toBe('ineligible');
  });
});
