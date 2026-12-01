import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { guildDirectory, submissionsFor } from '../../src/bot/submissions.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { Submissions, tookLead } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { runStore } from '../../src/db/runs.js';
import { saveGuildSettings } from '../../src/db/settings.js';

const S44 = readFileSync(join(import.meta.dirname, '../fixtures/share/44-attempt1-with-chat.txt'), 'utf8'); // 1:27.964
const share = (time: string, stage = 44) => S44.replace('1:27.964', time).replace('#44', `#${stage}`);

describe('tookLead (pure)', () => {
  it.each([
    ['first run of the day (empty board)', null, null, 90_000, true],
    ['overtakes the leader', 85_000, null, 80_000, true],
    ['ties the leader', 85_000, null, 85_000, true],
    ['slower than the leader', 85_000, null, 90_000, false],
    ['already leading alone, improves', 85_000, 85_000, 80_000, false],
    ['already tied for the lead, improves', 85_000, 85_000, 84_000, false],
    ['was behind, overtakes with a later run', 85_000, 95_000, 84_000, true],
    ['was behind, still behind', 85_000, 95_000, 90_000, false],
  ] as const)('%s', (_name, guildBefore, playerBefore, playerAfter, expected) => {
    expect(tookLead(guildBefore, playerBefore, playerAfter)).toBe(expected);
  });
});

describe('Submissions with callouts', () => {
  let db: DatabaseSync;
  let clock: FakeClock;
  let subs: Submissions;
  let n = 0;

  const paste = (userId: string, time: string, messageId = `m${++n}`, stage = 44) =>
    subs.fromMessage({ guildId: 'g1', channelId: 'c1', messageId, userId, content: share(time, stage), createdAt: clock.now() })!.recorded!;
  const timeCmd = (userId: string, time: string) => {
    const r = subs.fromCommand('g1', userId, time);
    if (!r.ok) throw new Error('bad time');
    return r.recorded;
  };

  beforeEach(() => {
    clock = new FakeClock('2026-11-14T15:00:00Z');
    db = openDb(':memory:', clock);
    saveGuildSettings(db, 'g1', { channelId: 'c1', calloutsEnabled: true }, 0);
    subs = submissionsFor(db, clock);
  });

  it('first run of the day takes the lead', () => {
    expect(paste('a', '1:30.000').tookLead).toBe(true);
  });

  it('overtaking and tying take the lead; slower runs and a leader improving do not', () => {
    paste('a', '1:30.000');
    expect(paste('b', '1:35.000').tookLead).toBe(false); // slower
    expect(timeCmd('b', '1:29.000').tookLead).toBe(true); // overtakes (a /time)
    expect(paste('a', '1:29.000').tookLead).toBe(true); // ties
    expect(paste('a', '1:28.000').tookLead).toBe(false); // a was already (tied) first
    expect(paste('a', '1:27.000').tookLead).toBe(false); // the leader improving
  });

  it('deleted runs do not count on the board', () => {
    paste('a', '1:10.000', 'gone');
    subs.onDelete('gone');
    expect(paste('b', '1:30.000').tookLead).toBe(true); // a's deleted 1:10 isn't the lead
  });

  it('only today counts: yesterday’s faster time does not block the lead', () => {
    clock.set('2026-11-13T15:00:00Z');
    paste('a', '1:00.000', 'y', 43); // yesterday's stage
    clock.set('2026-11-14T15:00:00Z');
    expect(paste('b', '1:30.000').tookLead).toBe(true);
  });

  it('an edit is judged against the board without the message itself', () => {
    paste('a', '1:30.000');
    paste('b', '1:40.000', 'mb');
    const edit = (time: string) =>
      subs.onEdit({ guildId: 'g1', channelId: 'c1', messageId: 'mb', userId: 'b', content: share(time), createdAt: clock.now() });
    const faster = edit('1:20.000');
    expect(faster.kind === 'recorded' && faster.recorded.tookLead).toBe(true);
    // Editing the leading message again (a typo fix that keeps it first) still holds the lead.
    const again = edit('1:21.000');
    expect(again.kind === 'recorded' && again.recorded.tookLead).toBe(true);
    const slower = edit('1:45.000');
    expect(slower.kind === 'recorded' && slower.recorded.tookLead).toBe(false);
  });

  it('is always false when callouts are off (the default), and reads no board then', () => {
    saveGuildSettings(db, 'g1', { calloutsEnabled: false }, 0);
    let boardReads = 0;
    const store = runStore(db);
    const counting = {
      ...store,
      guildBestOfDay: (...a: Parameters<typeof store.guildBestOfDay>) => (boardReads++, store.guildBestOfDay(...a)),
    };
    const off = new Submissions({ clock, runs: counting, guilds: guildDirectory(db, clock) });
    const r = off.fromCommand('g1', 'a', '1:30.000'); // first run of the day, but callouts are off
    expect(r.ok && r.recorded.tookLead).toBe(false);
    expect(boardReads).toBe(0);
    expect(paste('b', '1:00.000').tookLead).toBe(false);
  });
});

describe('runStore.guildBestOfDay', () => {
  it('is the board’s best for that guild and day, without deleted runs or an excluded message', () => {
    const clock = new FakeClock('2026-11-14T15:00:00Z');
    const db = openDb(':memory:', clock);
    for (const g of ['g1', 'g2']) saveGuildSettings(db, g, { channelId: 'c' }, 0);
    const subs = submissionsFor(db, clock);
    const day = toStageDay('2026-11-14');
    subs.fromMessage({ guildId: 'g1', channelId: 'c', messageId: 'm1', userId: 'a', content: share('1:20.000'), createdAt: clock.now() });
    subs.fromCommand('g1', 'b', '1:25.000');
    subs.fromCommand('g2', 'c', '1:00.000');
    const store = runStore(db);
    expect(store.guildBestOfDay('g1', day)).toBe(80_000);
    expect(store.guildBestOfDay('g1', day, 'm1')).toBe(85_000);
    subs.onDelete('m1');
    expect(store.guildBestOfDay('g1', day)).toBe(85_000);
    expect(store.guildBestOfDay('g1', toStageDay('2026-11-13'))).toBeNull();
  });
});
