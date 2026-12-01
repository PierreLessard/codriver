import type { DatabaseSync } from 'node:sqlite';
import { MessageFlags, PermissionFlagsBits, type InteractionReplyOptions } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommandContext, CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { REQUIRED_CHANNEL_PERMISSIONS } from '../../src/bot/permissions.js';
import { sendToGuildChannel } from '../../src/bot/recap.js';
import { RecapScheduler } from '../../src/bot/scheduler.js';
import { FakeClock } from '../../src/core/clock.js';
import { DISCORD_LIMITS } from '../../src/core/limits.js';
import { RecapNotSentError } from '../../src/core/schedule.js';
import type { StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { MAX_RECAP_DELAY_MINUTES } from '../../src/core/settings.js';
import { recapStore } from '../../src/db/recaps.js';
import { listGuildSettings, saveGuildSettings } from '../../src/db/settings.js';
import { FakeTimers } from '../helpers/fake-timers.js';

const HOUR = 3_600_000;
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let clock: FakeClock;
let db: DatabaseSync;
beforeEach(() => {
  clock = new FakeClock('2026-11-13T12:00:00Z');
  db = openDb(':memory:', clock);
});
afterEach(() => db.close());

// ---------------------------------------------------------------------------------------------

describe('scheduler: store.claim throwing for one guild', () => {
  function addGuild(guildId: string) {
    db.prepare('INSERT INTO guilds (guild_id, channel_id, recap_delay_minutes, created_at) VALUES (?, ?, 0, ?)').run(guildId, 'chan', clock.now());
    db.prepare('INSERT INTO recaps (guild_id, stage_day, claimed_at) VALUES (?, ?, 0)').run(guildId, '2026-11-12'); // yesterday done
  }

  /** recapStore, except claim() throws for one guild (a locked or corrupt row, say). */
  /** The real recap store, except `method` throws for guild `bad` (a locked or corrupt row). */
  function storeFailingFor(bad: string, method: 'claim' | 'lastClaimedDay' | 'markFailed' = 'claim') {
    const real = recapStore(db);
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === method) {
          return (guildId: string, ...rest: unknown[]) => {
            if (guildId === bad) throw new Error('database is locked');
            return (target[method] as (...a: unknown[]) => unknown)(guildId, ...rest);
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  }

  async function midnightPosts(
    bad: string,
    method: 'claim' | 'lastClaimedDay' | 'markFailed' = 'claim',
    post: (g: string) => Promise<void> = async () => {},
  ) {
    for (const g of ['a', 'b', 'c']) addGuild(g);
    const timers = new FakeTimers(clock);
    const posts: string[] = [];
    const s = new RecapScheduler({
      clock,
      store: storeFailingFor(bad, method),
      listGuilds: () => listGuildSettings(db),
      postRecap: async (g: string, d: StageDay) => {
        await post(g);
        posts.push(`${g} ${d}`);
      },
      setTimeout: timers.set,
      clearTimeout: timers.clear,
      log: quiet,
    });
    await s.start();
    await timers.elapse(13 * HOUR); // past 00:00 UTC
    await s.stop();
    return posts;
  }

  it('a throwing claim for the last guild does not stop the ones before it', async () => {
    expect(await midnightPosts('c')).toEqual(['a 2026-11-13', 'b 2026-11-13']);
  });

  it('a throwing claim for the first guild does not starve the others', async () => {
    expect(await midnightPosts('a')).toEqual(['b 2026-11-13', 'c 2026-11-13']);
  });

  it('a throwing claim in the middle skips only that guild', async () => {
    expect(await midnightPosts('b')).toEqual(['a 2026-11-13', 'c 2026-11-13']);
  });

  it('a throwing last-claim lookup skips only that guild instead of the whole due list', async () => {
    expect(await midnightPosts('a', 'lastClaimedDay')).toEqual(['b 2026-11-13', 'c 2026-11-13']);
  });

  it('a failed post whose outcome cannot be recorded still lets the next guilds post', async () => {
    // a's post fails for good, and recording that failure throws too (the store is locked for a).
    const posts = await midnightPosts('a', 'markFailed', async (g) => {
      if (g === 'a') throw new Error('Discord refused');
    });
    expect(posts).toEqual(['b 2026-11-13', 'c 2026-11-13']);
  });
});

// ---------------------------------------------------------------------------------------------

describe('sendToGuildChannel: a channel in a guild the bot has left', () => {
  const sent: unknown[] = [];
  const channel = (guildId: string) => ({ guildId, isSendable: () => true, send: async (o: unknown) => void sent.push(o) });
  const missingAccess = Object.assign(new Error('Missing Access'), { code: 50001, status: 403 });
  const unknownChannel = Object.assign(new Error('Unknown Channel'), { code: 10003, status: 404 });

  it.each([
    ['fetch answers Missing Access', () => Promise.reject(missingAccess)],
    ['fetch answers Unknown Channel', () => Promise.reject(unknownChannel)],
    ['fetch gives null', () => Promise.resolve(null)],
    ['a stale channel object from the old guild id', () => Promise.resolve(channel('old-guild'))],
  ])('%s: RecapNotSentError, and nothing is sent', async (_name, fetch) => {
    sent.length = 0;
    const client = { channels: { fetch }, user: { id: 'bot' } };
    await expect(sendToGuildChannel(client, 'g1', 'c1', { content: 'x' })).rejects.toBeInstanceOf(RecapNotSentError);
    expect(sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('/setup reply with every option on and the permissions warning', () => {
  const CHANNEL = '1234567890123456789';
  const PREVIOUS = '9876543210987654321';

  async function setupReply() {
    saveGuildSettings(db, '111111111111111111', { channelId: PREVIOUS }, 0);
    const replies: InteractionReplyOptions[] = [];
    const interaction: CommandInteraction = {
      commandName: 'setup',
      createdTimestamp: clock.now(),
      guildId: '111111111111111111',
      user: { id: 'u1' },
      memberPermissions: { has: (p: bigint) => p === PermissionFlagsBits.ManageGuild },
      options: {
        getString: () => null,
        getInteger: (name) => (name === 'recap_delay' ? MAX_RECAP_DELAY_MINUTES : null),
        getBoolean: (name) => (['nudges', 'callouts', 'weekly', 'attempts_done'].includes(name) ? true : null),
        getChannel: (name) => (name === 'channel' ? { id: CHANNEL } : null),
        getSubcommand: () => '',
      },
      reply: async (o) => void replies.push(o),
    };
    const ctx: CommandContext = {
      clock,
      db,
      wsPingMs: 0,
      missingBotPermissions: () => REQUIRED_CHANNEL_PERMISSIONS.map(([, name]) => name), // every one missing
    };
    expect(await dispatchCommand(interaction, ctx)).toBe(true);
    expect(replies).toHaveLength(1);
    return replies[0]!;
  }

  it('stays inside the 2000-character limit and keeps every line', async () => {
    const reply = await setupReply();
    const content = String(reply.content);
    expect(content.length).toBeLessThanOrEqual(DISCORD_LIMITS.content);
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect(content).toContain(`(was <#${PREVIOUS}>)`);
    expect(content).toContain(`${MAX_RECAP_DELAY_MINUTES} min after`);
    for (const on of ['Afternoon nudge is **on**', 'Lead callouts are **on**', 'Weekly recap is **on**', '"All attempts done" is **on**']) {
      expect(content).toContain(on);
    }
    for (const [, name] of REQUIRED_CHANNEL_PERMISSIONS) expect(content).toContain(name);
    expect(content).toContain('unofficial');
  });
});
