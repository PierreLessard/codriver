import type { DatabaseSync } from 'node:sqlite';
import { describeDiagnosis, diagnoseShare } from '../core/parse.js';
import type { Clock } from '../core/clock.js';
import { Submissions, type GuildDirectory, type ShareMessage } from '../core/submit.js';
import { runStore } from '../db/runs.js';
import { ensureGuild, ensureUser, getGuildSettings } from '../db/settings.js';

export const RECORDED_EMOJI = '✅';
/** A share from an earlier stage: not recorded (see src/core/submit.ts). */
export const STALE_EMOJI = '⏪';
/** A 🏁 RALLY52 header in the channel that doesn't parse: most likely a share format change. */
export const UNREADABLE_EMOJI = '❓';
/** The run took the lead today (/setup callouts; off by default). */
export const LEAD_EMOJI = '🥇';

/** GuildDirectory over src/db/settings.ts. */
export function guildDirectory(db: DatabaseSync, clock: Clock): GuildDirectory {
  return {
    channelIdFor: (guildId) => getGuildSettings(db, guildId)?.channelId ?? null,
    calloutsFor: (guildId) => getGuildSettings(db, guildId)?.calloutsEnabled ?? false,
    ensureGuild: (guildId) => ensureGuild(db, guildId, clock.now()),
    ensureUser: (userId) => ensureUser(db, userId, clock.now()),
  };
}

export function submissionsFor(db: DatabaseSync, clock: Clock): Submissions {
  return new Submissions({ clock, runs: runStore(db), guilds: guildDirectory(db, clock) });
}

/** The slice of a discord.js Message used here. Easy to fake in tests. */
export interface ChatMessage {
  id: string;
  guildId: string | null;
  channelId: string;
  createdTimestamp: number;
  content: string;
  author: { id: string; bot: boolean };
  webhookId: string | null;
  react(emoji: string): Promise<unknown>;
  /** `me` is true when the bot itself has reacted with that emoji; `remove()` removes the bot's. */
  reactions: { resolve(emoji: string): { me: boolean; users: { remove(): Promise<unknown> } } | null };
}

type Log = (message: string, err?: unknown) => void;
const defaultLog: Log = (message, err) => console.warn(message, err instanceof Error ? err.message : (err ?? ''));

/** Messages from people in a server; bots and webhooks never submit times. */
function toShareMessage(msg: ChatMessage): ShareMessage | null {
  if (!msg.guildId || msg.author.bot || msg.webhookId) return null;
  return {
    guildId: msg.guildId,
    channelId: msg.channelId,
    messageId: msg.id,
    userId: msg.author.id,
    content: msg.content,
    createdAt: msg.createdTimestamp,
  };
}

/**
 * Make the bot's own `emoji` reaction present or absent. Does nothing when it already is, so the
 * frequent no-op updates (link unfurls) cost no API calls. A missing Add Reactions permission must
 * not lose a recorded time, so reaction errors are only logged.
 */
async function setReaction(msg: ChatMessage, emoji: string, on: boolean, log: Log): Promise<void> {
  const reaction = msg.reactions.resolve(emoji);
  if (on === (reaction?.me ?? false)) return;
  const action = on ? msg.react(emoji) : reaction!.users.remove();
  await action.catch((err: unknown) => log(`Could not ${on ? 'add' : 'remove'} ${emoji} on message ${msg.id}:`, err));
}

/**
 * messageCreate: record share text in the watched channel. ✅ when something was recorded, ⏪ when
 * a block was stale (from an earlier stage; not recorded). Returns true if something was recorded.
 */
export async function handleMessageCreate(msg: ChatMessage, subs: Submissions, log: Log = defaultLog): Promise<boolean> {
  const share = toShareMessage(msg);
  if (!share) return false;
  const result = subs.fromMessage(share);
  if (!result) {
    // A share header in the watched channel that doesn't parse is most likely a rally52 format change. Say so (❓ and one value-free line) instead of staying silent.
    if (!subs.followsEdit({ guildId: share.guildId, channelId: share.channelId, messageId: share.messageId })) return false;
    const d = diagnoseShare(share.content);
    if (d.header && d.failure !== null) {
      log(`Message ${share.messageId}: ${describeDiagnosis(d)}`);
      await setReaction(msg, UNREADABLE_EMOJI, true, log);
    }
    return false;
  }
  if (result.recorded) await setReaction(msg, RECORDED_EMOJI, true, log);
  if (result.recorded?.tookLead) await setReaction(msg, LEAD_EMOJI, true, log);
  if (result.stale.length > 0) await setReaction(msg, STALE_EMOJI, true, log);
  return result.recorded !== null;
}

/**
 * messageUpdate: re-read the message, then make ✅ and ⏪ match what it now holds. 🥇: re-judged
 * when the edit replaced the runs (against the board without this message), removed when the
 * share was edited out, and left alone on an unchanged edit (e.g. a link unfurl).
 */
export async function handleMessageUpdate(msg: ChatMessage, subs: Submissions, log: Log = defaultLog): Promise<void> {
  return applyEdit(msg, subs, log);
}

/** A messageUpdate payload that may be partial (uncached message, edited after a restart). */
export interface UpdatedMessage {
  id: string;
  guildId: string | null;
  channelId: string;
  partial: boolean;
  fetch(): Promise<ChatMessage>;
}

/**
 * The messageUpdate event: an uncached (partial) message is fetched from Discord only
 * when the edit can matter (a server, and the watched channel or an already recorded message).
 * Edits and link unfurls anywhere else cost no API call. A failed fetch is one log line.
 */
export async function handleMessageUpdateEvent(message: ChatMessage | UpdatedMessage, subs: Submissions, log: Log = defaultLog): Promise<void> {
  if ('partial' in message && message.partial) {
    if (!message.guildId) return;
    if (!subs.followsEdit({ guildId: message.guildId, channelId: message.channelId, messageId: message.id })) return;
    let full: ChatMessage;
    try {
      full = await message.fetch();
    } catch (err) {
      log(`Could not fetch edited message ${message.id}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    return applyEdit(full, subs, log);
  }
  return applyEdit(message as ChatMessage, subs, log);
}

async function applyEdit(msg: ChatMessage, subs: Submissions, log: Log): Promise<void> {
  const share = toShareMessage(msg);
  if (!share) return;
  const result = subs.onEdit(share);
  if (result.kind === 'ignored') return;
  const hasRuns = result.kind === 'recorded' || (result.kind === 'unchanged' && result.hasRuns);
  await setReaction(msg, RECORDED_EMOJI, hasRuns, log);
  if (result.kind === 'recorded') await setReaction(msg, LEAD_EMOJI, result.recorded.tookLead, log);
  else if (result.kind === 'removed') await setReaction(msg, LEAD_EMOJI, false, log);
  await setReaction(msg, STALE_EMOJI, result.stale > 0, log);
}

/** messageDelete / messageDeleteBulk: the message's runs stop counting. */
export function handleMessageDelete(messageId: string, subs: Submissions): number {
  return subs.onDelete(messageId);
}
