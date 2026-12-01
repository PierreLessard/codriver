import { DiscordAPIError, HTTPError, type MessageCreateOptions } from 'discord.js';
import type { Clock } from '../core/clock.js';
import { MAX_STAGE_LINE, plainDetail, stageLine, stageSummary } from '../core/details.js';
import { buildRecap, type RecapMessage } from '../core/recap.js';
import { GuildGoneError, RecapNotSentError, RecapUnconfirmedError, recapDueAt, type PostOptions, type PostResult } from '../core/schedule.js';
import { dayStandings } from '../core/standings.js';
import type { GuildSettings, Run, StageDay } from '../core/types.js';
import { EMBED_COLOUR, PLAY_BUTTON_ROW } from './ui.js';

/** Discord API error 10004: the guild doesn't exist (for this bot). */
const UNKNOWN_GUILD = 10004;

/** Discord API errors that mean the message was definitely not accepted. */
const NOT_SENT_CODES = new Set<number | string>([
  50001, // Missing Access
  50013, // Missing Permissions
  10003, // Unknown Channel
]);

/**
 * Connection errors raised before a request reaches Discord (DNS, refused, unreachable, connect
 * timeout): nothing can have been posted. A reset or a request timeout (AbortError) can come after
 * Discord got the request, so those are "maybe sent". discord.js's REST layer has already retried
 * all of these before the error reaches us.
 */
const NOT_SENT_NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
/**
 * HTTP statuses from Discord's edge that are worth retrying but don't prove anything: the message is
 * usually not processed, but can be. Retried only after reading the channel (RecapUnconfirmedError).
 */
const UNCONFIRMED_HTTP_STATUSES = new Set([502, 503]);

/**
 * Whether a send error means Discord certainly didn't post the message, so it
 * is safe to retry blindly: the "not sent" API codes, and connection errors before the request.
 * 502/503 are only "unconfirmed" (isUnconfirmed). Everything else (500, 504, timeouts, resets,
 * unknown errors) is "maybe sent" and never retried, so a message is never posted twice.
 */
export function isCertainlyNotSent(err: unknown): boolean {
  if (err instanceof DiscordAPIError) return NOT_SENT_CODES.has(err.code);
  if (err instanceof HTTPError) return false;
  // Node and undici put the code on the error or on its cause ("fetch failed" -> cause.code).
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 3; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && NOT_SENT_NETWORK_CODES.has(code)) return true;
  }
  return false;
}

/** Whether a send error is worth retrying after a check of the channel: 502/503 from Discord's edge. */
export function isUnconfirmed(err: unknown): boolean {
  return err instanceof HTTPError && UNCONFIRMED_HTTP_STATUSES.has(err.status);
}


/** The slice of a discord.js Client used here; easy to fake in tests. */
export interface RecapClient {
  channels: { fetch(id: string): Promise<unknown> };
  /** The bot's own user, to recognise its earlier messages. Null before login. */
  user?: { id: string } | null;
  /** The guilds the bot is in (discord.js `client.guilds`), to stop at once for a guild it left. */
  guilds?: { cache: { has(guildId: string): boolean } };
}

/** What the "already posted?" check reads of a channel message. */
export interface PostedMessage {
  content: string;
  /** Titles of its embeds. */
  titles: string[];
}

/**
 * Before re-sending a post whose claim was left unfinished by a restart: look
 * at the channel's recent messages for this post by the bot since `since`, and skip the send if it's
 * there. If the history can't be read, nothing is sent (an error, so the claim is marked failed):
 * never posting twice comes first.
 */
export interface AlreadyPostedCheck {
  since: number;
  isThisPost(m: PostedMessage): boolean;
}

interface FetchedMessage {
  author?: { id: string } | null;
  createdTimestamp: number;
  content?: string | null;
  embeds?: readonly { title?: string | null }[];
}

interface SendableChannel {
  guildId?: string | null;
  isSendable(): boolean;
  send(options: MessageCreateOptions): Promise<unknown>;
  messages?: { fetch(options: { limit: number }): Promise<{ values(): Iterable<FetchedMessage> }> };
}

/** How many recent messages the "already posted?" check reads (Discord's maximum per request). */
const RECENT_MESSAGES = 50;
/** Discord's timestamp versus our claim time: allow for small clock differences. */
const CLOCK_SLACK_MS = 60_000;

async function alreadyPosted(client: RecapClient, channel: SendableChannel, check: AlreadyPostedCheck): Promise<boolean> {
  const botId = client.user?.id;
  if (!botId || !channel.messages) throw new Error("can't check whether it was already posted");
  const recent = await channel.messages.fetch({ limit: RECENT_MESSAGES });
  for (const m of recent.values()) {
    if (m.author?.id !== botId || m.createdTimestamp < check.since - CLOCK_SLACK_MS) continue;
    const titles = (m.embeds ?? []).map((e) => e.title ?? '');
    if (check.isThisPost({ content: m.content ?? '', titles })) return true;
  }
  return false;
}

export interface RecapDeps {
  client: RecapClient;
  clock: Clock;
  settingsOf(guildId: string): GuildSettings | null;
  /** The guild's counted runs on that stage day. */
  runsOn(guildId: string, day: StageDay): Run[];
  /** Of these users, the ones who have not opted out of pings. */
  pingable(userIds: string[]): string[];
}

/**
 * Send to a guild's configured channel. Throws RecapNotSentError only when nothing can have
 * reached Discord (fetch failed; channel missing, not sendable or in another guild; or the send
 * failed in a way isCertainlyNotSent recognises). Any other error is rethrown as is ("maybe sent").
 * With `check` (re-sending after a restart), returns 'already-posted' instead of sending when the
 * post is already in the channel.
 */
export async function sendToGuildChannel(
  client: RecapClient,
  guildId: string,
  channelId: string,
  options: MessageCreateOptions,
  check?: AlreadyPostedCheck,
): Promise<'sent' | 'already-posted'> {
  // Removed from that server: final, not "not sent" (which would be retried every few minutes).
  if (client.guilds && !client.guilds.cache.has(guildId)) {
    throw new GuildGoneError(`the bot is no longer in guild ${guildId}; not retried (its data is kept)`);
  }
  let channel: SendableChannel | null;
  try {
    channel = (await client.channels.fetch(channelId)) as SendableChannel | null;
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === UNKNOWN_GUILD) {
      throw new GuildGoneError(`Discord says guild ${guildId} is unknown; not retried (its data is kept)`, { cause: err });
    }
    throw new RecapNotSentError(`could not fetch channel ${channelId}: ${(err as Error).message}`, { cause: err });
  }
  if (!channel || typeof channel.isSendable !== 'function' || !channel.isSendable()) {
    throw new RecapNotSentError(`channel ${channelId} is not sendable`);
  }
  if (!('guildId' in channel) || channel.guildId !== guildId) {
    throw new RecapNotSentError(`channel ${channelId} is not in guild ${guildId}`);
  }
  if (check && (await alreadyPosted(client, channel, check))) return 'already-posted';
  try {
    await channel.send(options);
  } catch (err) {
    if (isCertainlyNotSent(err)) {
      throw new RecapNotSentError(`send failed before reaching Discord: ${(err as Error).message}`, { cause: err });
    }
    if (isUnconfirmed(err)) {
      throw new RecapUnconfirmedError(`Discord answered ${(err as HTTPError).status}; it may or may not have posted`, { cause: err });
    }
    throw err;
  }
  return 'sent';
}

/**
 * The day's stage line for message content, or null without share runs. Surface, location and
 * conditions come from players' share texts, so each passes the plainDetail whitelist (no markdown,
 * links or mentions survive), and the line is cut to MAX_STAGE_LINE.
 */
export function safeStageLine(runs: readonly Run[], day: StageDay): string | null {
  const summary = stageSummary(runs, day);
  return summary ? stageLine(summary, MAX_STAGE_LINE, plainDetail) : null;
}

/** The Discord message for a recap. Mentions are limited to exactly `pingUserIds`. */
export function recapMessageOptions(recap: RecapMessage): MessageCreateOptions {
  return {
    content: recap.content,
    embeds: [{ title: recap.embed.title, description: recap.embed.description, color: EMBED_COLOUR, footer: { text: recap.embed.footer } }],
    components: [PLAY_BUTTON_ROW],
    allowedMentions: { parse: [], users: [...recap.pingUserIds] },
  };
}

/**
 * postRecap for the scheduler: yesterday's final standings with medals, a Play button and pings
 * for the drivers who raced (minus opt-outs). Nobody raced: posts nothing and returns normally.
 *
 * Throws RecapNotSentError only when nothing can have reached Discord, so the scheduler retries;
 * any other error means "maybe sent" and is not retried.
 */
export function createPostRecap(deps: RecapDeps) {
  return async (guildId: string, day: StageDay, options: PostOptions = {}): Promise<PostResult> => {
    const settings = deps.settingsOf(guildId);
    const channelId = settings?.channelId ?? null;
    if (!settings || !channelId) throw new RecapNotSentError('no recap channel configured');

    const runs = deps.runsOn(guildId, day);
    const standings = dayStandings(runs, day);
    const recap = buildRecap({
      day,
      standings,
      pingable: standings.length > 0 ? deps.pingable(standings.map((s) => s.userId)) : [],
      lateByMs: deps.clock.now() - recapDueAt(day, settings),
      stageLine: safeStageLine(runs, day),
    });
    if (!recap) return; // nobody raced: nothing to post

    // Resuming after a restart: the recap's embed title names its stage day, so it's recognisable.
    const check = resumeCheck(options, (m) => m.titles.includes(recap.embed.title));
    const result = await sendToGuildChannel(deps.client, guildId, channelId, recapMessageOptions(recap), check);
    return result === 'already-posted' ? result : undefined;
  };
}

/** The AlreadyPostedCheck for a post being resumed after a restart; undefined otherwise. */
export function resumeCheck(options: PostOptions | undefined, isThisPost: AlreadyPostedCheck['isThisPost']): AlreadyPostedCheck | undefined {
  return options?.resumingSince === undefined ? undefined : { since: options.resumingSince, isThisPost };
}
