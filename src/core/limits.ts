/**
 * Discord's message limits, and helpers that keep long boards inside them. Pure.
 * https://discord.com/developers/docs/resources/message#embed-object-embed-limits
 */
export const DISCORD_LIMITS = {
  content: 2000,
  embedTitle: 256,
  embedDescription: 4096,
  embedFields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  /** Title, description, field names and values, footer and author name, all embeds together. */
  embedTotal: 6000,
  /** Users in allowedMentions.users. */
  mentionedUsers: 100,
} as const;

const moreLine = (n: number) => (n > 0 ? `\n…and ${n} more` : '');

/**
 * Join `lines` with newlines, showing at most `maxLines` and never more than `maxChars` in total.
 * Hidden lines are summarised as a final "…and n more" line, which is counted in the budget.
 */
export function fitLines(lines: readonly string[], opts: { maxLines: number; maxChars: number }): string {
  let shown = Math.min(lines.length, opts.maxLines);
  let length = lines.slice(0, shown).reduce((n, l, i) => n + l.length + (i > 0 ? 1 : 0), 0);
  while (shown > 0 && length + moreLine(lines.length - shown).length > opts.maxChars) {
    shown--;
    length -= lines[shown]!.length + (shown > 0 ? 1 : 0);
  }
  if (shown === 0 && lines.length > 0) return `…${lines.length} more`.slice(0, opts.maxChars);
  return lines.slice(0, shown).join('\n') + moreLine(lines.length - shown);
}

/** Room to keep for a mention list's " …and n more" note. */
export const MORE_MENTIONS_RESERVE = ' …and 999 more'.length;

/** " …and n more" after a mention list that had to stop early (empty when nobody was left out). */
export function moreMentions(leftOut: number): string {
  return leftOut > 0 ? ` …and ${leftOut} more` : '';
}
