import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { systemClock } from '../core/clock.js';
import { DEFAULT_DB_PATH } from '../db/db.js';
import { migrations } from '../db/migrations/index.js';
import { packageVersion } from '../version.js';
import { handleRequest, type WebResponse } from './app.js';
import { openReadOnlyDb } from './db.js';
import { PageCache } from './page-cache.js';

// npm run web -- --port 5173 [--host 127.0.0.1]
const { values } = parseArgs({
  options: { port: { type: 'string', default: '5173' }, host: { type: 'string', default: '127.0.0.1' } },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`Invalid --port ${values.port}`);
const dbPath = process.env.CODRIVER_DB?.trim() || DEFAULT_DB_PATH;

const db = openReadOnlyDb(dbPath, migrations.length);
const pageCache = new PageCache<WebResponse>();
const healthInfo = { version: packageVersion(), requiredSchema: migrations.length, startedAt: systemClock.now() };

const server = createServer((req, res) => {
  const out = handleRequest(req.method ?? 'GET', req.url ?? '/', { db, clock: systemClock, health: healthInfo, pageCache });
  res.writeHead(out.status, out.headers);
  res.end(req.method === 'HEAD' ? undefined : out.body);
});

server.listen(port, values.host, () => console.log(`Web leaderboard on http://${values.host}:${port}/g/<guildId>`));

const shutdown = () => {
  server.close();
  db.close();
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
