// One too-high stage number must not make the day's real shares stale.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { submissionsFor } from '../../src/bot/submissions.js';
import { FakeClock } from '../../src/core/clock.js';
import { type Submissions } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { saveGuildSettings } from '../../src/db/settings.js';

const S44 = readFileSync(join(import.meta.dirname, '../fixtures/share/44-attempt1-with-chat.txt'), 'utf8'); // stage 44, 1:27.964
const share = (stage: number, time = '1:27.964') => S44.replace('#44', `#${stage}`).replace('1:27.964', time);

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
let n = 0;
beforeEach(() => {
  clock = new FakeClock('2026-11-14T15:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0);
  subs = submissionsFor(db, clock);
});

/** A pasted share; returns which stages were recorded and which were stale (⏪). */
function paste(userId: string, content: string) {
  clock.advance(60_000);
  const r = subs.fromMessage({ guildId: 'g1', channelId: 'c1', messageId: `m${++n}`, userId, content, createdAt: clock.now() });
  return { recorded: r?.recorded?.runs.map((x) => x.stageNumber) ?? [], stale: r?.stale.map((s) => s.stage) ?? [] };
}

describe('one too-high stage number', () => {
  beforeEach(() => {
    // Yesterday the guild raced stage 43.
    clock.set('2026-11-13T15:00:00Z');
    paste('a', share(43));
    paste('b', share(43, '1:30.000'));
    clock.set('2026-11-14T09:00:00Z');
  });

  it("a #440 pasted first doesn't make the real #44 shares stale", () => {
    paste('x', share(440));
    expect(paste('a', share(44))).toEqual({ recorded: [44], stale: [] });
    expect(paste('b', share(44, '1:29.000'))).toEqual({ recorded: [44], stale: [] });
  });

  it('a #45 (one ahead) pasted first is an outlier too: the real #44 still counts', () => {
    paste('x', share(45));
    expect(paste('a', share(44))).toEqual({ recorded: [44], stale: [] });
  });

  it("an outlier in the same message doesn't make the message's real block stale", () => {
    expect(paste('a', `${share(440)}\n\n${share(44)}`).stale).toEqual([]);
  });

  it("keeps: yesterday's stage pasted after today's is still stale", () => {
    paste('a', share(44));
    expect(paste('c', share(43, '1:25.000'))).toEqual({ recorded: [], stale: [43] });
  });

  it("keeps: yesterday's stage is stale, today's is fresh", () => {
    paste('x', share(440));
    paste('a', share(44));
    expect(paste('c', share(42, '1:25.000')).stale).toEqual([42]);
  });

  it('a day after a skipped day: the ceiling follows the days, so #46 two days on is fine', () => {
    clock.set('2026-11-16T09:00:00Z'); // nobody raced on the 15th (stage 45)
    paste('x', share(460));
    expect(paste('a', share(46))).toEqual({ recorded: [46], stale: [] });
    expect(paste('b', share(45)).stale).toEqual([45]); // the 15th's stage, pasted late
  });

  it("a guild's first day can't be judged: falls back to the highest stage of the day)", () => {
    db.prepare('DELETE FROM runs').run();
    paste('a', share(44));
    expect(paste('b', share(43)).stale).toEqual([43]);
  });
});
