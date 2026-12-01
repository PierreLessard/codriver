// What the README promises about rally52: no contact with the game, nothing of theirs shipped, and
// "unofficial" wherever the bot introduces itself.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { commands } from '../src/bot/commands/index.js';
import { playText } from '../src/bot/commands/play.js';
import { PLAY_URL, RECAP_FOOTER } from '../src/core/recap.js';

const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
const sources = files.map((f) => [f, readFileSync(join('src', f), 'utf8')] as const);

/** Uses of the web request globals: `fetch` as a value (not a method or member name), `globalThis.fetch`, ... */
function networkUses(text: string): string[] {
  const globals = new Set(['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && globals.has(node.text)) {
      const p = node.parent;
      const isMember = ts.isMethodSignature(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p) || ts.isPropertyAssignment(p);
      const ofGlobal = ts.isPropertyAccessExpression(p) && p.name === node && /^(?:globalThis|global)$/.test(p.expression.getText());
      const ofOther = ts.isPropertyAccessExpression(p) && p.name === node && !ofGlobal;
      if (!(isMember && p.name === node) && !ofOther) found.push(p.getText());
    }
    node.forEachChild(visit);
  };
  visit(ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true));
  return found;
}

describe('no contact with rally52', () => {
  // discord.js makes every outbound connection; node:http only serves the web leaderboard.
  const ALLOWED = new Set(['discord.js', 'node:crypto', 'node:fs', 'node:http', 'node:path', 'node:sqlite', 'node:url', 'node:util']);

  it.each(sources)('%s imports nothing else that could reach the network', (_file, text) => {
    const imports = ts.preProcessFile(text).importedFiles.map((i) => i.fileName).filter((i) => !i.startsWith('.'));
    expect(imports.filter((i) => !ALLOWED.has(i))).toEqual([]);
  });

  it.each(sources)('%s makes no web requests', (_file, text) => {
    expect(networkUses(text)).toEqual([]);
    for (const [, names] of text.matchAll(/import (.*) from 'node:http'/g)) expect(names).toBe('{ createServer }');
  });

  it.each([
    'const a = async () => await fetch(u);',
    'const a = () => fetch(u);',
    'async function a() { void fetch(u); }',
    'const f = fetch;',
    'const a = () => globalThis.fetch(u);',
    'const a = { get: fetch };',
    'const a = () => new WebSocket(u);',
  ])('the check catches %s', (code) => {
    expect(networkUses(code)).not.toEqual([]);
  });

  it('links to the game as a plain link, without tracking', () => {
    expect(PLAY_URL).toBe('https://rally52.com');
  });
});

describe('nothing of rally52 is shipped', () => {
  it('has no images, sounds, fonts or models', () => {
    const all = ['src', 'test', 'deploy'].flatMap((d) => readdirSync(d, { recursive: true, encoding: 'utf8' }));
    expect(all.filter((f) => /\.(png|jpe?g|gif|webp|svg|ico|mp[34]|wav|ogg|woff2?|[ot]tf|glb|gltf|wasm)$/i.test(f))).toEqual([]);
  });
});

describe('says it is unofficial', () => {
  it.each(commands.map((c) => [c.definition.name, c] as const))('/%s', (_name, c) => {
    expect((c.definition as { description?: string }).description).toMatch(/unofficial/i);
  });

  it('in embeds, on /play and on the web page', () => {
    expect(RECAP_FOOTER).toMatch(/unofficial, not affiliated with rally52/i);
    expect(playText(null)).toMatch(/unofficial, not affiliated with rally52/i);
    expect(playText('Stage #55')).toMatch(/unofficial, not affiliated with rally52/i);
    expect(readFileSync('src/web/app.ts', 'utf8')).toMatch(/unofficial/);
  });

  it('in the README and NOTICE', () => {
    for (const f of ['README.md', 'NOTICE.md']) expect(readFileSync(f, 'utf8')).toMatch(/not affiliated with/i);
  });
});
