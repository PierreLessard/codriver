import type { DatabaseSync } from 'node:sqlite';
import { getGuildSettings } from '../../db/settings.js';

export const SETUP_HINT =
  "⚙️ This server isn't set up yet: someone with **Manage Server** should run `/setup channel:#your-rally-channel`. " +
  "Until then, pasted share texts aren't read.";

/** The setup hint when this guild has no channel yet (never ran /setup), else undefined. */
export function setupHint(db: DatabaseSync, guildId: string): string | undefined {
  return getGuildSettings(db, guildId)?.channelId ? undefined : SETUP_HINT;
}

/** `content` with the setup hint appended on its own line when the guild has no channel yet. */
export function withSetupHint(db: DatabaseSync, guildId: string, content: string): string {
  const hint = setupHint(db, guildId);
  return hint ? `${content}\n${hint}` : content;
}

/** Spread into a reply that has embeds: `{ content: hint }` before /setup, else nothing. */
export function setupHintContent(db: DatabaseSync, guildId: string): { content?: string } {
  const hint = setupHint(db, guildId);
  return hint ? { content: hint } : {};
}
