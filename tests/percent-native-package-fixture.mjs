import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { serializePortablePackage } from '../tools/portable-package.mjs';

const scenario = process.argv[2] ?? 'valid';
const archive = readFileSync(new URL('./fixtures/history/percent-10de6332.json.gz.b64', import.meta.url), 'utf8');
const fixtures = JSON.parse(gunzipSync(Buffer.from(archive, 'base64')));
if (!Object.hasOwn(fixtures, scenario)) throw new Error('unknown scenario: ' + scenario);
process.stdout.write(serializePortablePackage(fixtures[scenario]));
