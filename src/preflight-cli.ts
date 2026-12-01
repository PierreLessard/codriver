// npm run preflight [-- --service bot|web]   (after npm run build)
// Exit 0 when every checked service is ready, 1 with a short list of problems otherwise.
// Prints names and problems only, never values.
import { accessSync, constants, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_DB_PATH, probeSchemaVersion } from './db/db.js';
import { migrations } from './db/migrations/index.js';
import { PREFLIGHT_SERVICES, preflight, preflightReport, type PreflightService } from './preflight.js';

const { values } = parseArgs({ options: { service: { type: 'string' } } });
const services: PreflightService[] =
  values.service === undefined ? [...PREFLIGHT_SERVICES] : (PREFLIGHT_SERVICES.filter((s) => s === values.service) as PreflightService[]);
if (services.length === 0) {
  console.error('Usage: npm run preflight [-- --service bot|web]');
  process.exit(2);
}

const can = (path: string, mode: number) => {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
};

let failed = false;
for (const service of services) {
  const problems = preflight({
    service,
    env: (k) => process.env[k]?.trim() || null,
    probe: {
      exists: existsSync,
      readable: (p) => can(p, constants.R_OK),
      writable: (p) => can(p, constants.W_OK),
      schemaVersion: probeSchemaVersion,
      dirname,
    },
    requiredSchema: migrations.length,
    defaultDbPath: DEFAULT_DB_PATH,
  });
  for (const line of preflightReport(service, problems)) console.log(line);
  if (problems.length > 0) failed = true;
}
process.exit(failed ? 1 : 0);
