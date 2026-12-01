// The ❓ reaction for a share that no longer parses: the cases its defaults promise but nothing
// pinned yet. Edits never add ❓, quoted broken shares stay silent, and nothing a player typed
// reaches the log line.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  handleMessageCreate,
  handleMessageUpdate,
  RECORDED_EMOJI,
  submissionsFor,
  UNREADABLE_EMOJI,
  type ChatMessage,
} from '../../src/bot/submissions.js';
import { FakeClock } from '../../src/core/clock.js';
import type { Submissions } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { saveGuildSettings } from '../../src/db/settings.js';

const S43 = readFileSync(join(import.meta.dirname, '../fixtures/share/43-attempt3-no-pb.txt'), 'utf8');
const badTime = (t: string) => t.replace('1:29.674', '1m29s');

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
let logs: string[];
const log = (m: string) => void logs.push(m);

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0);
  subs = submissionsFor(db, clock);
  logs = [];
});

function fakeMessage(content: string) {
  const reacted: string[] = [];
  const unreacted: string[] = [];
  const mine = new Set<string>();
  const message: ChatMessage = {
    id: 'm1',
    guildId: 'g1',
    channelId: 'rally',
    createdTimestamp: clock.now(),
    content,
    author: { id: 'u1', bot: false },
    webhookId: null,
    react: async (emoji) => {
      reacted.push(emoji);
      mine.add(emoji);
    },
    reactions: {
      resolve: (emoji) =>
        mine.has(emoji)
          ? { me: true, users: { remove: async () => void (unreacted.push(emoji), mine.delete(emoji)) } }
          : null,
    },
  };
  return { message, reacted, unreacted };
}

describe('❓ for a share that no longer parses', () => {
  it('an edit that breaks a recorded share removes ✅ but adds no ❓ and logs nothing', async () => {
    const f = fakeMessage(S43);
    await handleMessageCreate(f.message, subs, log);
    expect(f.reacted).toEqual([RECORDED_EMOJI]);
    f.message.content = badTime(S43);
    await handleMessageUpdate(f.message, subs, log);
    expect(f.unreacted).toEqual([RECORDED_EMOJI]);
    expect(f.reacted).toEqual([RECORDED_EMOJI]); // no ❓ added
    expect(logs).toEqual([]);
  });

  it('a quoted broken share stays silent', async () => {
    const quoted = badTime(S43)
      .split('\n')
      .map((l) => (l ? `> ${l}` : l))
      .join('\n');
    const f = fakeMessage(quoted);
    expect(await handleMessageCreate(f.message, subs, log)).toBe(false);
    expect(f.reacted).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('chat that only mentions RALLY52 stays silent', async () => {
    const f = fakeMessage('who else is doing RALLY52 #43 tonight?');
    await handleMessageCreate(f.message, subs, log);
    expect(f.reacted).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('nothing the player typed reaches the log line, only counts and yes/no facts', async () => {
    // A broken share wrapped in chat, with planted text where a name, place or link could be.
    const planted = ['SECRET-NICK', 'Secretville', 'https://evil.example/x', '@everyone', '123456789012345678'];
    const content =
      `hey ${planted[0]} look ${planted[2]} ${planted[3]} <@${planted[4]}>\n` +
      badTime(S43).replace('Germany', planted[1]!);
    const f = fakeMessage(content);
    await handleMessageCreate(f.message, subs, log);
    expect(f.reacted).toEqual([UNREADABLE_EMOJI]);
    expect(logs).toHaveLength(1);
    for (const p of planted) expect(logs[0]).not.toContain(p);
    expect(logs[0]).toMatch(/^Message m1: unrecognised share \(\d+ lines, header yes, time no\)/);
  });
});
