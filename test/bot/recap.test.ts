import type { DatabaseSync } from 'node:sqlite';
import { ButtonStyle, ComponentType, DiscordAPIError, type MessageCreateOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { createPostRecap, type RecapClient, type RecapDeps } from '../../src/bot/recap.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { MAX_STAGE_LINE } from '../../src/core/details.js';
import { LATE_RECAP_MS, PLAY_URL } from '../../src/core/recap.js';
import { RecapNotSentError } from '../../src/core/schedule.js';
import { periodWindow } from '../../src/core/standings.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { getGuildSettings, pingableUsers, saveGuildSettings, setPingsEnabled } from '../../src/db/settings.js';

const day = toStageDay('2026-11-13');
/** Recap due time for `day` with the default 5 min delay. */
const DUE = Date.parse('2026-11-14T00:05:00Z');

let db: DatabaseSync;
let clock: FakeClock;

function apiError(code: number) {
  return new DiscordAPIError({ code, message: `error ${code}` }, code, 403, 'POST', '/channels/c1/messages', {});
}

function fakeChannel(opts: { guildId?: string | null; sendable?: boolean; sendError?: unknown } = {}) {
  const sent: MessageCreateOptions[] = [];
  const channel = {
    guildId: opts.guildId === undefined ? 'g1' : opts.guildId,
    isSendable: () => opts.sendable ?? true,
    send: async (m: MessageCreateOptions) => {
      if (opts.sendError) throw opts.sendError;
      sent.push(m);
    },
  };
  return { channel, sent };
}

function clientWith(fetch: (id: string) => Promise<unknown>): RecapClient {
  return { channels: { fetch } };
}

function insertRun(userId: string, timeMs: number, onDay = '2026-11-13', deletedAt: number | null = null) {
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, 0)').run(userId);
  db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at, deleted_at)
     VALUES ('g1', ?, ?, ?, 'command', ?, ?)`,
  ).run(userId, onDay, timeMs, Date.parse(`${onDay}T12:00:00Z`), deletedAt);
}

/** A share run on the day with its run_details row; the text fields are what the share text claimed. */
function insertShare(
  userId: string,
  timeMs: number,
  attempt: number,
  text: { surface?: string; location?: string; conditions?: string } = {},
) {
  insertRun(userId, timeMs);
  const id = (db.prepare('SELECT MAX(id) AS id FROM runs').get() as { id: number }).id;
  db.prepare("UPDATE runs SET source = 'share', stage_number = 44 WHERE id = ?").run(id);
  db.prepare(
    `INSERT INTO run_details (run_id, attempt, attempts_max, splits, surface, location, conditions, turns, distance_km, game_rank, new_pb)
     VALUES (?, ?, 3, 'GGYRW', ?, ?, ?, 17, 2.1, NULL, 0)`,
  ).run(id, attempt, text.surface ?? 'Snow', text.location ?? 'Sweden', text.conditions ?? 'Sunset');
}

/** Deps wired like src/bot/main.ts, against an in-memory database. */
function deps(client: RecapClient, overrides: Partial<RecapDeps> = {}): RecapDeps {
  return {
    client,
    clock,
    settingsOf: (g) => getGuildSettings(db, g),
    runsOn: (g, d) => runsInWindow(db, g, periodWindow('day', d)),
    pingable: (ids) => pingableUsers(db, ids),
    ...overrides,
  };
}

beforeEach(() => {
  clock = new FakeClock(DUE);
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0);
});

describe('createPostRecap', () => {
  it('posts the standings with medals, a Play link button, the footer and pings for everyone who raced', async () => {
    insertRun('a', 83_456);
    insertRun('b', 84_000);
    insertRun('b', 90_000); // slower second run does not count
    insertRun('c', 70_000, '2026-11-12'); // other day
    const { channel, sent } = fakeChannel();
    const fetched: string[] = [];
    await createPostRecap(deps(clientWith(async (id) => (fetched.push(id), channel))))('g1', day);

    expect(fetched).toEqual(['c1']);
    expect(sent).toHaveLength(1);
    const msg = sent[0]!;
    expect(msg.content).toMatch(/GG <@a> <@b>$/);
    expect(msg.allowedMentions).toEqual({ parse: [], users: ['a', 'b'] });
    const embed = msg.embeds![0] as { description: string; footer: { text: string } };
    expect(embed.description).toBe('🥇 <@a> **1:23.456**\n🥈 <@b> **1:24.000** (+0.544)');
    expect(embed.footer.text).toMatch(/unofficial/);
    expect(msg.components).toEqual([
      {
        type: ComponentType.ActionRow,
        components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label: "Play today's stage", url: PLAY_URL }],
      },
    ]);
  });

  it('adds the stage line and attempts from share runs, nothing for /time runs', async () => {
    insertShare('a', 83_456, 1);
    insertShare('b', 84_000, 2);
    insertShare('x', 99_000, 3, { surface: 'Gravel' }); // outvoted stage description
    insertRun('c', 90_000); // /time
    const { channel, sent } = fakeChannel();
    await createPostRecap(deps(clientWith(async () => channel)))('g1', day);
    const msg = sent[0]!;
    expect(String(msg.content).split('\n')[1]).toBe('Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km');
    expect((msg.embeds![0] as { description: string }).description.split('\n')).toEqual([
      '🥇 <@a> **1:23.456** · 1/3 🎯',
      '🥈 <@b> **1:24.000** (+0.544) · 2/3',
      '🥉 <@c> **1:30.000** (+6.544)',
      '` 4.` <@x> **1:39.000** (+15.544) · 3/3',
    ]);
    expect(msg.allowedMentions).toEqual({ parse: [], users: ['a', 'b', 'c', 'x'] });
  });

  it('renders a hostile hand-typed location inert: no masked link, mention or heading survives', async () => {
    insertShare('a', 83_456, 1, {
      location: '[Free nitro](https://evil.example) <@123> <#456> <t:1:R>',
      conditions: '# Heading\n-# small ||spoiler|| **bold** `code`',
    });
    const { channel, sent } = fakeChannel();
    await createPostRecap(deps(clientWith(async () => channel)))('g1', day);
    const lines = String(sent[0]!.content).split('\n');
    expect(lines).toHaveLength(3); // first line, stage line, GG: the newline in the share text is gone
    expect(lines[1]).toBe(
      'Stage #44 · Snow · Free nitro (https evil.example) 123 456 t 1 R · Heading - small spoiler bold code · 17 turns · 2.1 km',
    );
    // Besides the fixed `Stage #44`, no markdown, link or mention character survives.
    expect(lines[1]!.replace('Stage #44', '')).not.toMatch(/[[\]<>@#*_~|`:/]/);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [], users: ['a'] });
  });

  it('cuts a long stage line to MAX_STAGE_LINE characters', async () => {
    insertShare('a', 83_456, 1, { location: 'Sweden '.repeat(40) });
    const { channel, sent } = fakeChannel();
    await createPostRecap(deps(clientWith(async () => channel)))('g1', day);
    const line = String(sent[0]!.content).split('\n')[1]!;
    expect([...line]).toHaveLength(MAX_STAGE_LINE);
    expect(line.endsWith('…')).toBe(true);
  });

  it('has no stage line when every run that day came from /time', async () => {
    insertRun('a', 83_456);
    const { channel, sent } = fakeChannel();
    await createPostRecap(deps(clientWith(async () => channel)))('g1', day);
    expect(String(sent[0]!.content).split('\n')).toEqual([
      '🏁 **Stage day 2026-11-13 is done!** 1 driver raced. Here are the final standings.',
      'GG <@a>',
    ]);
  });

  it('does not ping a driver who opted out, but still lists them', async () => {
    insertRun('a', 83_456);
    insertRun('quiet', 84_000);
    setPingsEnabled(db, 'quiet', false, 0);
    const { channel, sent } = fakeChannel();
    await createPostRecap(deps(clientWith(async () => channel)))('g1', day);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [], users: ['a'] });
    expect(sent[0]!.content).not.toContain('<@quiet>');
    expect((sent[0]!.embeds![0] as { description: string }).description).toContain('<@quiet>');
  });

  it('posts nothing for a day nobody raced (deleted runs do not count), without touching Discord', async () => {
    insertRun('a', 83_456, '2026-11-13', 123);
    let fetches = 0;
    await expect(
      createPostRecap(deps(clientWith(async () => (fetches++, fakeChannel().channel))))('g1', day),
    ).resolves.toBeUndefined();
    expect(fetches).toBe(0);
  });

  it('measures lateness from the guild recap time: on time pings, late does not', async () => {
    insertRun('a', 83_456);
    saveGuildSettings(db, 'g1', { recapDelayMinutes: 60 }, 0);

    clock.set(DUE + LATE_RECAP_MS); // 55 min after the 01:00 recap time: still on time
    let { channel, sent } = fakeChannel();
    await createPostRecap(deps(clientWith(async () => channel)))('g1', day);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [], users: ['a'] });

    clock.set(Date.parse('2026-11-14T08:00:00Z')); // 7 h after the 01:00 recap time
    ({ channel, sent } = fakeChannel());
    await createPostRecap(deps(clientWith(async () => channel)))('g1', day);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [], users: [] });
    expect(sent[0]!.content).toMatch(/about 7 hours late, so no pings/);
    expect(sent[0]!.content).not.toContain('<@');
  });

  describe('RecapNotSentError contract', () => {
    beforeEach(() => insertRun('a', 83_456));

    it('throws it when no channel is configured or the guild is unknown', async () => {
      saveGuildSettings(db, 'g1', { channelId: null }, 0);
      const post = createPostRecap(deps(clientWith(async () => fakeChannel().channel)));
      await expect(post('g1', day)).rejects.toBeInstanceOf(RecapNotSentError);
      await expect(post('unknown', day)).rejects.toBeInstanceOf(RecapNotSentError);
    });

    it.each([
      ['fetch rejects', clientWith(async () => Promise.reject(apiError(50001)))],
      ['channel not found', clientWith(async () => null)],
      ['channel not sendable', clientWith(async () => fakeChannel({ sendable: false }).channel)],
      ['channel in another guild', clientWith(async () => fakeChannel({ guildId: 'other' }).channel)],
      ['channel with no guild (DM)', clientWith(async () => fakeChannel({ guildId: null }).channel)],
    ])('throws it when %s', async (_name, client) => {
      await expect(createPostRecap(deps(client))('g1', day)).rejects.toBeInstanceOf(RecapNotSentError);
    });

    it.each([50001, 50013, 10003])('wraps Discord error %i from send', async (code) => {
      const { channel } = fakeChannel({ sendError: apiError(code) });
      await expect(createPostRecap(deps(clientWith(async () => channel)))('g1', day)).rejects.toBeInstanceOf(
        RecapNotSentError,
      );
    });

    it('passes other send errors through (maybe sent: no retry)', async () => {
      for (const err of [apiError(50035), new Error('socket hang up')]) {
        const { channel } = fakeChannel({ sendError: err });
        await expect(createPostRecap(deps(clientWith(async () => channel)))('g1', day)).rejects.toBe(err);
      }
    });
  });
});
