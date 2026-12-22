import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export function historicalTransport(archive, scenario) {
  const encoded = readFileSync(new URL(archive, import.meta.url), 'utf8');
  const cases = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')));
  if (!Object.hasOwn(cases, scenario)) throw new Error('Unknown historical fixture: ' + scenario);
  return cases[scenario];
}
