import { readFileSync } from 'node:fs';

/** package.json's version, as /healthz reports it. Read relative to this module, in src/ and dist/ alike. */
export function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}
