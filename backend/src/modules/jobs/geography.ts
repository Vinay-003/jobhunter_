const countries: Record<string, string[]> = {
  india: ['india', 'in'], 'united states': ['united states', 'usa', 'us'], canada: ['canada', 'ca'],
  france: ['france', 'fr'], germany: ['germany', 'de'], 'united kingdom': ['united kingdom', 'uk', 'great britain'], australia: ['australia', 'au'],
};
const usStates = /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV)\b/i;
const canadianProvinces = /,\s*(?:AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)\b/i;
const cities: Record<string, RegExp> = { france: /\bparis\b(?!\s*,\s*(?:tx|texas)\b)/i, india: /\b(?:delhi|mumbai|bengaluru|bangalore|hyderabad|pune|chennai|kolkata|noida|gurugram|gurgaon|madurai|kanniyakumari|kanyakumari|karnataka|maharashtra|tamil nadu|telangana|kerala|gujarat|rajasthan|uttar pradesh|west bengal)\b/i, canada: /\b(?:toronto|vancouver|montreal|ottawa|calgary)\b/i, germany: /\b(?:hamburg|berlin|munich|münchen|frankfurt)\b/i };
export const normalizePlace = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export function inferCountry(value: string | null | undefined): string | null {
  if (!value) return null;
  const explicit = Object.entries(countries).find(([, aliases]) => aliases.some(a => a.length > 2 && new RegExp(`\\b${a}\\b`, 'i').test(value)));
  if (explicit) return explicit[0];
  const exactAlias = Object.entries(countries).find(([, aliases]) => aliases.includes(normalizePlace(value)));
  if (exactAlias) return exactAlias[0];
  const knownCity = Object.entries(cities).find(([, re]) => re.test(value));
  if (knownCity) return knownCity[0];
  if (usStates.test(value)) return 'united states';
  if (canadianProvinces.test(value)) return 'canada';
  return null;
}
export const countryAliases = countries;


export function isIndiaOnlyLocationSearch(locations: string[]): boolean {
  return locations.length > 0 && locations.every(location => inferCountry(location) === 'india');
}

const indiaExclusion = /\b(?:exclud(?:e[sd]?|ing)|except(?: for)?|outside(?: of)?)\s+india\b|\b(?:india|indian|(?:candidates|applicants|residents)\s+(?:from|in|based in)\s+india)\b[^.!?;\n]{0,30}\b(?:not eligible|not accepted|cannot apply|may not apply|are excluded)\b/i;
const restrictedRemoteRegion = /\b(?:eu(?:rope(?:an union)?)?|eea|emea|us|usa|united states|uk|united kingdom|canada|latam|latin america)\s*(?:(?:citizens?|residents?|applicants?|candidates?)\s*)?only\b/i;
const applicantGeography = /\b(?:applicants?|candidates?|applications?|residents?|hiring)\b[^.!?;\n]{0,56}\b(?:from|in|based in|located in|anywhere in)\s+(?:(?:the )?country of )?([^.!?;\n]+)/gi;
const worldwideLocation = /^(?:remote\s+)?(?:worldwide|global|anywhere(?: in the world)?)(?:\s+remote)?$/i;

export function canApplyFromIndia(location: string, workMode: string | null, description: string): boolean {
  const scope = normalizePlace(location);
  if (indiaExclusion.test(`${location}\n${description}`) || restrictedRemoteRegion.test(`${location}\n${description}`)) return false;

  const country = inferCountry(location);
  const worldwide = worldwideLocation.test(scope);
  const remote = /\bremote\b/i.test(location) || workMode?.toLowerCase() === 'remote' || worldwide ||
    /\b(?:fully remote|100% remote|work remotely|(?:this|the) role is remote)\b/i.test(description);
  if (!remote) {
    const advertisedLocation = description.match(/\b(?:job location|work location|location)\s*:\s*([^.!?;\n]{1,100})/i)?.[1];
    return (country ?? inferCountry(advertisedLocation)) === 'india';
  }

  const hiringRegions = [...description.matchAll(applicantGeography)]
    .map(match => match[1].replace(/\s+(?:are|may|can|must|will|to)\b.*$/i, '').trim());
  const explicitlyIndia = hiringRegions.some(region => /\bindia\b/i.test(region));
  if (explicitlyIndia) return true;
  // A named foreign hiring region overrides a broad remote listing label.
  if (hiringRegions.some(region => inferCountry(region) !== null ||
      /\b(?:europe|eu|eea|emea|latin america|latam)\b/i.test(region))) return false;

  const explicitlyWorldwide = /\b(?:applicants?|candidates?|applications?)\s+(?:(?:are\s+)?(?:welcome|accepted)\s+)?(?:from\s+)?(?:worldwide|globally|anywhere in the world)\b|\b(?:open to|accept(?:s|ing)?)\s+(?:applicants?|candidates?|applications?)\s+(?:from\s+)?(?:worldwide|globally|anywhere in the world)\b/i.test(description);
  return country === 'india' || worldwide || explicitlyWorldwide;
}
