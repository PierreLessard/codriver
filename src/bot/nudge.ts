import type { Clock } from '../core/clock.js';
import { addDays, nextRollover } from '../core/clock.js';
import { buildNudge, NUDGE_MAX_LATE_MS, nudgeDueAt } from '../core/nudge.js';
import { RecapNotSentError, type PostOptions, type PostResult } from '../core/schedule.js';
import { dayStandings } from '../core/standings.js';
import type { GuildSettings, Run, StageDay } from '../core/types.js';
import { resumeCheck, sendToGuildChannel, type RecapClient } from './recap.js';
import { PLAY_BUTTON_ROW } from './ui.js';

export interface NudgeDeps {
  client: RecapClient;
  clock: Clock;
  settingsOf(guildId: string): GuildSettings | null;
  /** The guild's counted runs on that stage day. */
  runsOn(guildId: string, day: StageDay): Run[];
  /** Of these users, the ones who have not opted out of pings. */
  pingable(userIds: string[]): string[];
}

/**
 * Post function for the nudge scheduler (`plan: nudgePlan`): pings people who raced yesterday
 * (in yesterday's finishing order) and have no counted run today, minus opt-outs. Sends nothing,
 * and returns normally, when nudges were turned off meanwhile, the window has passed, or nobody
 * qualifies. Same RecapNotSentError rules as the recap.
 */
export function createPostNudge(deps: NudgeDeps) {
  return async (guildId: string, day: StageDay, options: PostOptions = {}): Promise<PostResult> => {
    const settings = deps.settingsOf(guildId);
    const channelId = settings?.channelId ?? null;
    if (!settings || !channelId) throw new RecapNotSentError('no channel configured');
    if (!settings.nudgesEnabled) return;
    const now = deps.clock.now();
    // Belt and braces: the plan already only offers today's nudge inside its window.
    if (now < nudgeDueAt(day) || now - nudgeDueAt(day) > NUDGE_MAX_LATE_MS) return;

    const yesterday = dayStandings(deps.runsOn(guildId, addDays(day, -1)), addDays(day, -1)).map((s) => s.userId);
    const racedToday = new Set(deps.runsOn(guildId, day).map((r) => r.userId));
    const candidates = yesterday.filter((id) => !racedToday.has(id));
    const allowed = new Set(candidates.length > 0 ? deps.pingable(candidates) : []);
    const nudge = buildNudge({
      userIds: candidates.filter((id) => allowed.has(id)),
      msUntilReset: nextRollover(now) - now,
    });
    if (!nudge) return;

    // Resuming after a restart: one nudge per guild and day, and it starts with ⏰.
    const check = resumeCheck(options, (m) => m.content.startsWith('⏰'));
    const result = await sendToGuildChannel(
      deps.client,
      guildId,
      channelId,
      {
        content: nudge.content,
        components: [PLAY_BUTTON_ROW],
        allowedMentions: { parse: [], users: [...nudge.pingUserIds] },
      },
      check,
    );
    return result === 'already-posted' ? result : undefined;
  };
}
