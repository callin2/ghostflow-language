import { historicalTransport } from './fixtures/history/read-transport.mjs';
process.stdout.write(historicalTransport('native-gfb11-periodic-package-fixture-10de6332.gz.b64', process.argv[2] ?? 'valid'));
