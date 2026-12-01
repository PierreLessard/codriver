import type { DatabaseSync } from 'node:sqlite';
import { ButtonStyle, ComponentType, type MessageCreateOptions } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPostNudge, type NudgeDeps } from '../../src/bot/nudge.js';
import type { RecapClient } from '../../src/bot/recap.js';
import { RecapScheduler } from '../../src/bot/scheduler.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { nudgePlan } from '../../src/core/nudge.js';
import { PLAY_URL } from '../../src/core/recap.js';
import { RecapNotSentError } from '../../src/core/schedule.js';
import { periodWindow } from '../../src/core/standings.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { nudgeStore, recapStore } from '../../src/db/recaps.js';
import { getGuildSettings, listGuildSettings, pingableUsers, saveGuildSettings, setPingsEnabled } from '../../src/db/settings.js';
import { FakeTimers } from '../helpers/fake-timers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let db: DatabaseSync;
let clock: FakeClock;
let sent: MessageCreateOptions[];

const channel = {
  guildId: 'g1',
  isSendable: () => true,
  send: async (m: MessageCreateOptions) => void sent.push(m),
};
const client: RecapClient = { channels: { fetch: async () => channel } };

function insertRun(userId: string, day: string, timeMs = 60_000, deletedAt: number | null = null) {
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, 0)').run(userId);
  db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at, deleted_at)
     VALUES ('g1', ?, ?, ?, 'command', ?, ?)`,
  ).run(userId, day, timeMs, Date.parse(`${day}T12:00:00Z`), deletedAt);
}

/** Deps wired like src/bot/main.ts, against an in-memory database. */
function deps(overrides: Partial<NudgeDeps> = {}): NudgeDeps {
  return {
    client,
    clock,
    settingsOf: (g) => getGuildSettings(db, g),
    runsOn: (g, d) => runsInWindow(db, g, periodWindow('day', d)),
    pingable: (ids) => pingableUsers(db, ids),
    ...overrides,
  };
}

const today = toStageDay('2026-11-13');
const yesterday = '2026-11-12';

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  db = openDb(':memory:', clock);
  sent = [];
  saveGuildSettings(db, 'g1', { channelId: 'c1', nudgesEnabled: true }, 0);
});

afterEach(() => db.close());

describe('createPostNudge', () => {
  it('pings people who raced yesterday, in finishing order, minus today’s racers and opt-outs', async () => {
    insertRun('slow', yesterday, 90_000);
    insertRun('fast', yesterday, 50_000);
    insertRun('done', yesterday, 70_000);
    insertRun('done', today);
    insertRun('quiet', yesterday);
    setPingsEnabled(db, 'quiet', false, 0);
    insertRun('undone', yesterday, 80_000);
    insertRun('undone', today, 60_000, 123); // deleted run today does not count
    insertRun('newbie', today); // raced today only: not nudged

    await createPostNudge(deps())('g1', today);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [], users: ['fast', 'undone', 'slow'] });
    expect(sent[0]!.content).toMatch(/^⏰ <@fast> <@undone> <@slow>: /);
    expect(sent[0]!.content).toContain('about 6 hours');
    expect(sent[0]!.components).toEqual([
      {
        type: ComponentType.ActionRow,
        components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label: "Play today's stage", url: PLAY_URL }],
      },
    ]);
  });

  it('sends nothing when nobody qualifies', async () => {
    insertRun('a', yesterday);
    insertRun('a', today);
    await createPostNudge(deps())('g1', today);
    expect(sent).toEqual([]);
  });

  it('sends nothing if nudges were turned off, or outside the window', async () => {
    insertRun('a', yesterday);
    saveGuildSettings(db, 'g1', { nudgesEnabled: false }, 0);
    await createPostNudge(deps())('g1', today);
    saveGuildSettings(db, 'g1', { nudgesEnabled: true }, 0);
    clock.set('2026-11-13T20:30:00Z');
    await createPostNudge(deps())('g1', today);
    clock.set('2026-11-13T17:00:00Z');
    await createPostNudge(deps())('g1', today);
    expect(sent).toEqual([]);
  });

  it('throws RecapNotSentError without a channel (shared send path covers the rest)', async () => {
    insertRun('a', yesterday);
    saveGuildSettings(db, 'g1', { channelId: null }, 0);
    await expect(createPostNudge(deps())('g1', today)).rejects.toBeInstanceOf(RecapNotSentError);
    const wrongGuild: RecapClient = { channels: { fetch: async () => ({ ...channel, guildId: 'other' }) } };
    saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0);
    await expect(createPostNudge(deps({ client: wrongGuild }))('g1', today)).rejects.toBeInstanceOf(RecapNotSentError);
  });
});

describe('nudge scheduler', () => {
  let timers: FakeTimers;

  function makeNudger() {
    return new RecapScheduler({
      clock,
      store: nudgeStore(db),
      listGuilds: () => listGuildSettings(db),
      postRecap: createPostNudge(deps()),
      plan: nudgePlan,
      label: 'Nudge',
      setTimeout: timers.set,
      clearTimeout: timers.clear,
      log: quiet,
    });
  }

  beforeEach(() => {
    clock.set('2026-11-13T12:00:00Z');
    timers = new FakeTimers(clock);
    insertRun('a', yesterday);
  });

  it('sends once at 18:00 UTC, not again that day, and again the next day', async () => {
    const s = makeNudger();
    await s.start();
    await timers.elapse(6 * HOUR - 1);
    expect(sent).toEqual([]);
    await timers.elapse(1);
    expect(sent).toHaveLength(1);
    expect(clock.now()).toBe(Date.parse('2026-11-13T18:00:00Z'));
    await timers.elapse(5 * HOUR);
    expect(sent).toHaveLength(1);
    insertRun('a', '2026-11-13'); // 'a' raced on the 13th, so is nudged on the 14th
    await timers.elapse(DAY);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.allowedMentions).toEqual({ parse: [], users: ['a'] });
    await s.stop();
  });

  it('does not double send across a restart inside the window', async () => {
    clock.set('2026-11-13T18:10:00Z');
    const first = makeNudger();
    await first.start();
    await first.stop();
    clock.advance(20 * 60_000);
    const second = makeNudger();
    await second.start();
    await timers.elapse(HOUR);
    expect(sent).toHaveLength(1);
    expect(db.prepare('SELECT stage_day, posted_at IS NOT NULL AS posted FROM nudges').all()).toEqual([
      { stage_day: '2026-11-13', posted: 1 },
    ]);
    await second.stop();
  });

  it('a restart inside the window still sends late-but-acceptable nudges', async () => {
    clock.set('2026-11-13T19:30:00Z');
    const s = makeNudger();
    await s.start();
    expect(sent).toHaveLength(1);
    await s.stop();
  });

  it('skips the nudge when the box was down past the window, and resumes the next day', async () => {
    const s = makeNudger();
    await s.start();
    clock.set('2026-11-13T21:00:00Z'); // suspended through 18:00 to 20:00
    await timers.elapse(0);
    await timers.elapse(2 * HOUR);
    expect(sent).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM nudges').get()).toEqual({ n: 0 });
    insertRun('a', '2026-11-13');
    await timers.elapse(DAY);
    expect(sent).toHaveLength(1);
    await s.stop();
  });

  it('never sends for guilds with nudges off (the default), and does not touch recap claims', async () => {
    saveGuildSettings(db, 'g1', { nudgesEnabled: false }, 0);
    const s = makeNudger();
    await s.start();
    await timers.elapse(2 * DAY);
    expect(sent).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM nudges').get()).toEqual({ n: 0 });
    expect(recapStore(db).lastClaimedDay('g1')).toBeNull();
    await s.stop();
  });
});
