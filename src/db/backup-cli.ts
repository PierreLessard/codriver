import { parseArgs } from 'node:util';
import { systemClock } from '../core/clock.js';
import { backupDatabase } from './backup.js';
import { DEFAULT_DB_PATH } from './db.js';

// npm run backup -- --dir /var/lib/codriver/backups [--keep 14]   (after npm run build)
const { values } = parseArgs({
  options: { dir: { type: 'string' }, keep: { type: 'string', default: '14' } },
});
if (!values.dir) throw new Error('Pass --dir <backup directory>.');
const keep = Number(values.keep);
const dbPath = process.env.CODRIVER_DB?.trim() || DEFAULT_DB_PATH;

const { file, pruned } = await backupDatabase({ dbPath, dir: values.dir, keep, clock: systemClock });
console.log(`Backed up ${dbPath} to ${file}${pruned.length > 0 ? `; removed ${pruned.length} old backup(s)` : ''}`);
