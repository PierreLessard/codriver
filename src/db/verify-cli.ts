import { pathToFileURL } from 'node:url';
import { DEFAULT_DB_PATH } from './db.js';
import { migrations } from './migrations/index.js';
import { describeReport, verifyLiveDatabase, verifyNewestBackup } from './verify.js';

/**
 * Production self-checks (after npm run build). A failure exits non-zero, so it shows in
 * `systemctl status` and `systemctl --failed`, with the reason in the journal.
 *   node dist/db/verify-cli.js --backups /var/lib/codriver/backups   newest backup: integrity_check
 *   node dist/db/verify-cli.js --live                                 CODRIVER_DB: quick_check (read-only)
 */
export function runVerify(args: readonly string[], env: NodeJS.ProcessEnv, out: (line: string) => void): number {
  const required = migrations.length;
  if (args[0] === '--backups' && args[1]) {
    const report = verifyNewestBackup(args[1], required);
    out(describeReport('Backup', report));
    return report.ok ? 0 : 1;
  }
  if (args[0] === '--live' && args.length === 1) {
    const report = verifyLiveDatabase(env.CODRIVER_DB?.trim() || DEFAULT_DB_PATH, required);
    out(describeReport('Database', report));
    return report.ok ? 0 : 1;
  }
  out('Usage: verify-cli.js --backups <dir> | --live');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runVerify(process.argv.slice(2), process.env, (line) => console.log(line));
}
