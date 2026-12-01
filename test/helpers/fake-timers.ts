import type { FakeClock } from '../../src/core/clock.js';

/**
 * Fake timers keyed to the FakeClock. `elapse` moves the clock forward, firing each timer at its
 * due time. Moving the clock with `clock.advance` alone is a suspended VM: the pending timer then
 * fires late, on the next `elapse`.
 */
export class FakeTimers {
  #pending = new Map<number, { at: number; fn: () => void }>();
  #nextId = 1;
  constructor(private clock: FakeClock) {}
  get count() {
    return this.#pending.size;
  }
  set = (fn: () => void, ms: number) => {
    const id = this.#nextId++;
    this.#pending.set(id, { at: this.clock.now() + ms, fn });
    return id;
  };
  clear = (id: unknown) => void this.#pending.delete(id as number);
  async elapse(ms: number) {
    const end = this.clock.now() + ms;
    for (;;) {
      const [id, t] = [...this.#pending].sort((x, y) => x[1].at - y[1].at)[0] ?? [];
      if (id === undefined || t!.at > end) break;
      this.#pending.delete(id);
      this.clock.set(Math.max(this.clock.now(), t!.at));
      t!.fn();
      await settle();
    }
    this.clock.set(end);
  }
}

/** Let the async tick started by a timer run to completion. */
export async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}
