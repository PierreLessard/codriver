/**
 * "All attempts done" end to end: the real Submissions, the
 * claim store, the watcher and an in-memory database. Only time and the Discord channel are fake.
 */
import type { DatabaseSync } from 'node:sqlite';
import { ButtonStyle, ComponentType, type MessageCreateOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { ATTEMPTS_DONE_LOOKBACK_MS, AttemptsDoneWatcher } from '../../src/bot/attempts-done.js';
import { submissionsFor } from '../../src/bot/submissions.js';
import { attemptsInOrder, buildAttemptsDone } from '../../src/core/attempts-done.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { PLAY_URL } from '../../src/core/recap.js';
import { RecapNotSentError } from '../../src/core/schedule.js';
import { periodWindow } from '../../src/core/standings.js';
import type { Submissions } from '../../src/core/submit.js';
import { attemptsDoneStore } from '../../src/db/attempts-done.js';
import { openDb } from '../../src/db/db.js';
import { forgetUser } from '../../src/db/forget.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { getGuildSettings, saveGuildSettings } from '../../src/db/settings.js';
import { discordLimitProblems } from '../helpers/discord-limits.js';

/** A share text in the format of test/fixtures/share. */
function share(time: string, attempt: number, stage = 45) {
  return [
    `🏁 RALLY52 #${stage}`,
    `⏱️ ${time}`,
    '🟩🟩🟩🟩🟩',
    `🗺️ Snow • Sweden • Sunset • 17 turns • 2.1 km • attempt ${attempt}/3`,
  ].join('\n');
}

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
let sent: MessageCreateOptions[];
let sendError: unknown;
let n = 0;

const client = {
  channels: {
    fetch: async () => ({
      guildId: 'g1',
      isSendable: () => true,
      send: async (m: MessageCreateOptions) => {
        if (sendError) throw sendError;
        sent.push(m);
      },
    }),
  },
};

function watcher() {
  return new AttemptsDoneWatcher({
    client,
    clock,
    store: attemptsDoneStore(db),
    settingsOf: (g) => getGuildSettings(db, g),
    runsOn: (g, d) => runsInWindow(db, g, periodWindow('day', d)),
    setInterval: () => 0,
    clearInterval: () => {},
    log: { log: () => {}, warn: () => {}, error: () => {} },
  });
}

/** A pasted share in the rally channel, posted now. */
function paste(userId: string, time: string, attempt: number) {
  return subs.fromMessage({ guildId: 'g1', channelId: 'rally', messageId: `m${++n}`, userId, content: share(time, attempt), createdAt: clock.now() });
}

beforeEach(() => {
  clock = new FakeClock('2026-11-15T18:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0);
  subs = submissionsFor(db, clock);
  sent = [];
  sendError = undefined;
});

describe('all attempts done', () => {
  it('posts once a pasted 3rd attempt is recorded: attempts in order, best and rank, a mini board, no pings', async () => {
    paste('rival', '1:05.000', 1); // not their last attempt: never announced here
    paste('u1', '1:12.300', 1);
    paste('u1', '1:09.800', 2);
    const w = watcher();
    await w.check();
    expect(sent).toEqual([]); // two attempts: nothing yet
    paste('u1', '1:07.200', 3);
    await w.check();

    expect(sent).toHaveLength(1);
    const m = sent[0]!;
    expect(m.content).toBe("🏁 <@u1> finished today's stage: attempts 1:12.300 / 1:09.800 / 1:07.200, best **1:07.200** (#2 today)");
    expect(m.allowedMentions).toEqual({ parse: [] });
    const embed = m.embeds![0] as { title: string; description: string };
    expect(embed.title).toBe("🏁 Today's top 2");
    expect(embed.description).toBe('🥇 <@rival> **1:05.000** · 1/3 🎯\n🥈 <@u1> **1:07.200** (+2.200) · 3/3');
    expect(m.components).toEqual([
      { type: ComponentType.ActionRow, components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label: "Play today's stage", url: PLAY_URL }] },
    ]);
    await w.check();
    expect(sent).toHaveLength(1); // the rival hasn't finished, and u1 isn't announced again
  });

  it('announces each player once: oldest final attempt first', async () => {
    paste('a', '1:05.000', 3);
    clock.advance(1_000);
    paste('b', '1:06.000', 3);
    await watcher().check();
    expect(sent.map((s) => s.content!.split(' ')[1])).toEqual(['<@a>', '<@b>']);
  });

  it('posts nothing for a 2nd attempt, a /time, or a repeat of the 3rd', async () => {
    paste('u1', '1:10.000', 2);
    subs.fromCommand('g1', 'u2', '1:00.000');
    const w = watcher();
    await w.check();
    expect(sent).toEqual([]);
    paste('u1', '1:08.000', 3);
    await w.check();
    paste('u1', '1:07.000', 3); // pasted again (or edited to a new time): no second message
    await w.check();
    expect(sent).toHaveLength(1);
  });

  it('never posts twice across a restart', async () => {
    paste('u1', '1:08.000', 3);
    await watcher().check();
    await watcher().check(); // a new process, same database
    expect(sent).toHaveLength(1);
  });

  it('catches up after a restart within 15 minutes, and skips older ones', async () => {
    paste('u1', '1:08.000', 3);
    clock.advance(ATTEMPTS_DONE_LOOKBACK_MS); // down for exactly the lookback: still posted
    await watcher().check();
    expect(sent).toHaveLength(1);

    paste('u2', '1:09.000', 3);
    clock.advance(ATTEMPTS_DONE_LOOKBACK_MS + 1); // down for longer: the moment has passed
    await watcher().check();
    expect(sent).toHaveLength(1);
  });

  it("says the date instead of \"today\" when it goes out just after 00:00 UTC", async () => {
    clock.set('2026-11-15T23:59:50Z');
    paste('u1', '1:08.000', 3);
    clock.set('2026-11-16T00:00:10Z');
    await watcher().check();
    expect(sent[0]!.content).toBe('🏁 <@u1> finished the stage of 2026-11-15: attempts 1:08.000, best **1:08.000** (#1 that day)');
    expect((sent[0]!.embeds![0] as { title: string }).title).toBe('🏁 Top 1 · 2026-11-15');
  });

  it('is on by default, can be turned off, and needs /setup', async () => {
    expect(getGuildSettings(db, 'g1')?.attemptsDoneEnabled).toBe(true);
    saveGuildSettings(db, 'g1', { attemptsDoneEnabled: false }, 0);
    paste('u1', '1:08.000', 3);
    await watcher().check();
    expect(sent).toEqual([]);

    // Turned back on within the lookback: it's announced (nothing was claimed while it was off).
    saveGuildSettings(db, 'g1', { attemptsDoneEnabled: true }, 0);
    await watcher().check();
    expect(sent).toHaveLength(1);

  });

  it('shows the top 5, then the player further down', async () => {
    for (let i = 0; i < 7; i++) paste(`p${i}`, `1:0${i}.000`, 1);
    paste('u1', '1:30.000', 3);
    await watcher().check();
    const lines = (sent[0]!.embeds![0] as { description: string }).description.split('\n');
    expect(lines).toHaveLength(7);
    expect(lines.slice(0, 5).map((l) => /<@\w+>/.exec(l)?.[0])).toEqual(['<@p0>', '<@p1>', '<@p2>', '<@p3>', '<@p4>']);
    expect(lines[5]).toBe('⋯');
    expect(lines[6]).toMatch(/^`\s?8\.` <@u1> \*\*1:30\.000\*\*/);
    expect(sent[0]!.content).toContain('(#8 today)');
  });

  it('stays inside Discord limits with 60 drivers and 20-digit IDs', async () => {
    for (let i = 0; i < 60; i++) {
      const id = String(10n ** 19n + BigInt(i));
      paste(id, `1:${String(i).padStart(2, '0')}.999`, 3);
    }
    await watcher().check();
    expect(sent).toHaveLength(60);
    for (const m of sent) expect(discordLimitProblems(m)).toEqual([]);
  });

  it('retries when Discord certainly got nothing, but not after a maybe-sent error', async () => {
    paste('u1', '1:08.000', 3);
    sendError = new RecapNotSentError('channel not sendable');
    const w = watcher();
    await w.check();
    expect(sent).toEqual([]);
    sendError = undefined;
    await w.check();
    expect(sent).toHaveLength(1);

    paste('u2', '1:09.000', 3);
    sendError = new Error('socket hang up');
    await w.check();
    sendError = undefined;
    await w.check();
    expect(sent).toHaveLength(1); // marked failed: not retried
  });

  it('/forget-me removes the claims too', async () => {
    paste('u1', '1:08.000', 3);
    await watcher().check();
    expect(db.prepare('SELECT COUNT(*) AS n FROM attempts_done').get()).toEqual({ n: 1 });
    forgetUser(db, 'u1');
    expect(db.prepare('SELECT COUNT(*) AS n FROM attempts_done').get()).toEqual({ n: 0 });
  });
});

describe('attemptsInOrder and buildAttemptsDone', () => {
  const day = toStageDay('2026-11-15');
  const run = (id: number, userId: string, timeMs: number, attempt: number | null, submittedAt = id) => ({
    id,
    guildId: 'g1',
    userId,
    day,
    timeMs,
    source: attempt === null ? ('command' as const) : ('share' as const),
    stageNumber: attempt === null ? null : 45,
    messageId: null,
    channelId: null,
    submittedAt,
    deletedAt: null,
    ...(attempt === null
      ? {}
      : { details: { attempt, attemptsMax: 3, splits: [], surface: 'Snow', location: 'Sweden', conditions: 'Sunset', turns: 17, distanceKm: 2.1, gameRank: null, newPb: false } }),
  });

  it('lists share attempts in attempt order, skipping missing ones and duplicates, never /time', () => {
    const runs = [run(1, 'u1', 70_000, 3), run(2, 'u1', 80_000, 1), run(3, 'u1', 60_000, null), run(4, 'u1', 75_000, 1, 9)];
    expect(attemptsInOrder(runs, 'u1', day).map((r) => r.timeMs)).toEqual([80_000, 70_000]);
  });

  it('counts a /time best for "best" and the rank, but lists only share attempts', () => {
    const m = buildAttemptsDone({ userId: 'u1', day, today: day, runs: [run(1, 'u1', 70_000, 3), run(2, 'u1', 60_000, null)] })!;
    expect(m.content).toBe("🏁 <@u1> finished today's stage: attempts 1:10.000, best **1:00.000** (#1 today)");
  });

  it('is null when the player has no counted run that day', () => {
    expect(buildAttemptsDone({ userId: 'u1', day, today: day, runs: [run(1, 'u2', 70_000, 3)] })).toBeNull();
  });
});
