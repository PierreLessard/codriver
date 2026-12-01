import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Cheap guards for deploy/: units must start files the build produces, and the example env must
 * stay fake.
 */
const DEPLOY = 'deploy';
const read = (name: string) => readFileSync(join(DEPLOY, name), 'utf8');
const units = readdirSync(DEPLOY).filter((f) => f.endsWith('.service'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };

describe('deploy units', () => {
  it('has the bot, web and backup units, and the backup timer', () => {
    expect(units.sort()).toEqual([
      'codriver-backup.service',
      'codriver-bot.service',
      'codriver-web.service',
    ]);
    expect(readdirSync(DEPLOY).filter((f) => f.endsWith('.timer')).sort()).toEqual([
      'codriver-backup.timer',
    ]);
  });

  it.each(units)('%s runs compiled entries that exist in src/, as the codriver user, never tsx', (unit) => {
    const text = read(unit);
    const execs = [...text.matchAll(/^ExecStart=(.*)$/gm)].map((m) => m[1]!);
    expect(execs.length).toBeGreaterThan(0);
    for (const exec of execs) {
      const entry = /^\/usr\/local\/bin\/codriver-node (dist\/\S+\.js)/.exec(exec);
      expect(entry, `${exec}: uses codriver-node and a dist/ entry`).not.toBeNull();
      const src = entry![1]!.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts');
      expect(existsSync(src), `${src} exists`).toBe(true);
    }
    expect(text).toMatch(/^User=codriver$/m);
    expect(text).toMatch(/^NoNewPrivileges=true$/m);
    expect(text).toMatch(/^ReadWritePaths=\/var\/lib\/codriver$/m);
    expect(text).not.toMatch(/tsx|watch/);
  });

  const section = (text: string, name: string) => {
    const start = text.indexOf(`[${name}]`);
    const next = text.indexOf('\n[', start + 1);
    return start < 0 ? '' : text.slice(start, next < 0 ? undefined : next);
  };
  const longRunning = units.filter((u) => /^Type=simple$/m.test(read(u)));
  const oneshots = units.filter((u) => /^Type=oneshot$/m.test(read(u)));

  it('every unit is either a long-running service or a timer-run oneshot', () => {
    expect(longRunning.sort()).toEqual(['codriver-bot.service', 'codriver-web.service']);
    expect(oneshots.sort()).toEqual(['codriver-backup.service']);
  });

  it.each(longRunning)('%s restarts on failure, gently and without ever giving up', (unit) => {
    const text = read(unit);
    const service = section(text, 'Service');
    expect(service).toMatch(/^Restart=on-failure$/m);
    expect(Number(/^RestartSec=(\d+)$/m.exec(service)?.[1])).toBeGreaterThanOrEqual(10);
    expect(service).toMatch(/^RestartSteps=\d+$/m);
    expect(service).toMatch(/^RestartMaxDelaySec=\d+min$/m);
    // StartLimit* belongs in [Unit]; 0 means no rate limit, so a long outage never leaves it stopped.
    expect(section(text, 'Unit')).toMatch(/^StartLimitIntervalSec=0$/m);
    expect(service).not.toMatch(/^StartLimit/m);
  });

  it.each(oneshots)('%s does not restart: a failure stays visible until its timer runs again', (unit) => {
    expect(read(unit)).not.toMatch(/^Restart=/m);
  });

  it('the backup unit verifies the newest backup right after making it', () => {
    const execs = [...read('codriver-backup.service').matchAll(/^ExecStart=(.*)$/gm)].map((m) => m[1]!);
    expect(execs).toEqual([
      '/usr/local/bin/codriver-node dist/db/backup-cli.js --dir /var/lib/codriver/backups --keep 14',
      '/usr/local/bin/codriver-node dist/db/verify-cli.js --backups /var/lib/codriver/backups',
    ]);
  });

  it('only the bot unit reads the env file with the token', () => {
    expect(read('codriver-bot.service')).toMatch(/^EnvironmentFile=\/etc\/codriver\/env$/m);
    expect(read('codriver-web.service')).not.toMatch(/^EnvironmentFile=/m);
    expect(read('codriver-backup.service')).not.toMatch(/^EnvironmentFile=/m);
  });

  it('the web server listens on localhost only, matching the Caddyfile', () => {
    expect(read('codriver-web.service')).toMatch(/--host 127\.0\.0\.1 --port 8080/);
    expect(read('Caddyfile.example')).toMatch(/reverse_proxy 127\.0\.0\.1:8080/);
  });

  it('npm scripts run compiled entries that exist in src/', () => {
    const entries = Object.values(pkg.scripts).flatMap((s) => /dist\/\S+\.js/.exec(s) ?? []);
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) expect(existsSync(e.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts')), e).toBe(true);
  });
});

describe('deploy/env.example', () => {
  const env = read('env.example');
  it('uses fake values, global commands and no dev guild', () => {
    expect(env).toMatch(/^DISCORD_TOKEN=your-bot-token$/m);
    expect(env).toMatch(/^DISCORD_APP_ID=0+$/m);
    expect(env).toMatch(/^DISCORD_COMMAND_SCOPE=global$/m);
    expect(env).not.toMatch(/^DISCORD_DEV_GUILD_ID=/m);
  });
});

