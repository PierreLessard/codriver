import { describe, expect, it } from 'vitest';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import type { StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { claimStore, nudgeStore, recapStore } from '../../src/db/recaps.js';
import { listGuildSettings } from '../../src/db/settings.js';

const clock = new FakeClock('2026-11-14T00:05:00Z');

describe('recapStore', () => {
  it('claims once, tracks the latest claimed day and records the outcome', () => {
    const db = openDb(':memory:', clock);
    db.prepare("INSERT INTO guilds (guild_id, channel_id, created_at) VALUES ('g1', 'c1', 0), ('g2', NULL, 0)").run();
    const store = recapStore(db);
    const d13 = toStageDay('2026-11-13');
    const d12 = toStageDay('2026-11-12');

    expect(store.lastClaimedDay('g1')).toBeNull();
    expect(store.claim('g1', d13, clock.now())).toBe(true);
    expect(store.claim('g1', d13, clock.now())).toBe(false);
    expect(store.claim('g1', d12, clock.now())).toBe(true);
    expect(store.lastClaimedDay('g1')).toBe('2026-11-13');
    expect(store.lastClaimedDay('g2')).toBeNull();

    store.markPosted('g1', d13, clock.now() + 1);
    store.markFailed('g1', d12, clock.now() + 2, 'x'.repeat(1000));
    const rows = db.prepare('SELECT stage_day, posted_at, failed_at, length(error) AS len FROM recaps ORDER BY stage_day').all();
    expect(rows).toEqual([
      { stage_day: '2026-11-12', posted_at: null, failed_at: clock.now() + 2, len: 500 },
      { stage_day: '2026-11-13', posted_at: clock.now() + 1, failed_at: null, len: null },
    ]);
  });

  it('release removes only an unsent claim, never a posted or failed one', () => {
    const db = openDb(':memory:', clock);
    db.prepare("INSERT INTO guilds (guild_id, created_at) VALUES ('g1', 0)").run();
    const store = recapStore(db);
    const [d11, d12, d13] = ['2026-11-11', '2026-11-12', '2026-11-13'].map(toStageDay) as [StageDay, StageDay, StageDay];
    for (const d of [d11, d12, d13]) store.claim('g1', d, clock.now());
    store.markPosted('g1', d12, clock.now());
    store.markFailed('g1', d11, clock.now(), 'boom');

    for (const d of [d11, d12, d13]) store.release('g1', d);
    const days = db.prepare('SELECT stage_day FROM recaps ORDER BY stage_day').all();
    expect(days).toEqual([{ stage_day: '2026-11-11' }, { stage_day: '2026-11-12' }]);
    expect(store.claim('g1', d13, clock.now())).toBe(true); // can be claimed again
  });

  it('nudge claims are separate from recap claims, and unknown claim tables are refused', () => {
    const db = openDb(':memory:', clock);
    db.prepare("INSERT INTO guilds (guild_id, created_at) VALUES ('g1', 0)").run();
    const day = toStageDay('2026-11-13');
    expect(nudgeStore(db).claim('g1', day, 0)).toBe(true);
    expect(nudgeStore(db).claim('g1', day, 0)).toBe(false);
    expect(recapStore(db).lastClaimedDay('g1')).toBeNull();
    expect(recapStore(db).claim('g1', day, 0)).toBe(true);
    expect(() => claimStore(db, 'runs; DROP TABLE guilds' as never)).toThrow(/Unknown claim table/);
  });

  it('lists guild settings', () => {
    const db = openDb(':memory:', clock);
    db.prepare("INSERT INTO guilds (guild_id, channel_id, recap_delay_minutes, created_at) VALUES ('g1', 'c1', 10, 0)").run();
    expect(listGuildSettings(db)).toEqual([
      { guildId: 'g1', channelId: 'c1', recapDelayMinutes: 10, nudgesEnabled: false, calloutsEnabled: false, weeklyEnabled: false, attemptsDoneEnabled: true },
    ]);
  });
});
