import { DISCORD_LIMITS as L } from '../../src/core/limits.js';

interface EmbedLike {
  title?: string;
  description?: string;
  fields?: { name: string; value: string }[];
  footer?: { text: string };
  author?: { name: string };
}

interface MessageLike {
  content?: string | null;
  embeds?: readonly unknown[];
  allowedMentions?: { parse?: readonly string[]; users?: readonly string[] };
}

/** Every Discord limit this message breaks (empty when it would be accepted). */
export function discordLimitProblems(msg: MessageLike): string[] {
  const problems: string[] = [];
  const check = (what: string, length: number, max: number) => {
    if (length > max) problems.push(`${what}: ${length} > ${max}`);
  };
  check('content', msg.content?.length ?? 0, L.content);

  const embeds = (msg.embeds ?? []) as EmbedLike[];
  check('embeds', embeds.length, 10);
  let total = 0;
  embeds.forEach((e, i) => {
    check(`embed ${i} title`, e.title?.length ?? 0, L.embedTitle);
    check(`embed ${i} description`, e.description?.length ?? 0, L.embedDescription);
    check(`embed ${i} fields`, e.fields?.length ?? 0, L.embedFields);
    for (const f of e.fields ?? []) {
      check(`embed ${i} field name`, f.name.length, L.fieldName);
      check(`embed ${i} field value`, f.value.length, L.fieldValue);
    }
    check(`embed ${i} footer`, e.footer?.text.length ?? 0, L.footer);
    total +=
      (e.title?.length ?? 0) +
      (e.description?.length ?? 0) +
      (e.footer?.text.length ?? 0) +
      (e.author?.name.length ?? 0) +
      (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
  });
  check('embeds total', total, L.embedTotal);

  const users = msg.allowedMentions?.users;
  if (users) {
    check('allowedMentions.users', users.length, L.mentionedUsers);
    // Content must mention exactly the users allowed to be pinged.
    const mentioned = [...new Set([...(msg.content ?? '').matchAll(/<@!?(\d+)>/g)].map((m) => m[1]!))];
    if (mentioned.join() !== [...users].join()) problems.push('content mentions differ from allowedMentions.users');
  }
  return problems;
}
