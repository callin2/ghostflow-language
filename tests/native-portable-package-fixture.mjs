import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { serializePortablePackage } from '../tools/portable-package.mjs';

// Rust reader compatibility: signed fixtures produced by Language 10de6332.
const archive = readFileSync(new URL('./fixtures/history/native-portable-10de6332.json.gz.b64', import.meta.url), 'utf8');
const cases = JSON.parse(gunzipSync(Buffer.from(archive, 'base64')));
const scenario = process.argv[2] ?? 'valid';
if (!Object.hasOwn(cases, scenario)) throw new Error('Unknown historical fixture: ' + scenario);
process.stdout.write(serializePortablePackage(cases[scenario]));
