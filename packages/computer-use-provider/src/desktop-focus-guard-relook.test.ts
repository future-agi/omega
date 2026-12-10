import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startKeepingFocus } from "./desktop-state.js";
import { PersonControl } from "./xdotool-input.js";

/**
 * The focus guard looks again right after it gives the keyboard back, so an app window that takes the keyboard again after that restore and
 * before the guard's next paced look counts as a fresh change and is restored again, even when it is the same window as before.
 *
 * Scripted: the desktop's xdotool answers are functions of the fake clock, and Take over is the real {@link PersonControl}.
 */
type Io = Parameters<typeof startKeepingFocus>[0] & { windows(): Promise<ReadonlySet<string>> };
type Guard = { readonly stop: AbortSignal; track(running: Promise<void>): void };
const keep = startKeepingFocus as (io: Io, signal: AbortSignal, guard?: Guard) => Promise<void>;

let t0 = 0;
const at = () => Date.now() - t0;
beforeEach(() => { vi.useFakeTimers(); t0 = Date.now(); });
afterEach(() => { vi.useRealTimers(); });

/** A display where a restore moves the keyboard, and the app's window "9" takes it back `stealAfter` ms after each guard restore. */
function display(options: { readonly stealAfter: number; readonly restoreMoves?: boolean }) {
  const state = { active: "1", steals: true };
  const restores: { readonly window: string | undefined; readonly at: number }[] = [];
  let looks = 0;
  const io: Io = {
    active: async () => { looks += 1; return state.active; },
    start: async () => undefined,
    restore: async (window) => {
      restores.push({ window, at: at() });
      if (options.restoreMoves !== false) state.active = window ?? "1";
      if (state.steals) setTimeout(() => { if (state.steals) state.active = "9"; }, options.stealAfter);
    },
    windows: async () => new Set(["1"])
  };
  return { io, state, restores, looks: () => looks };
}

function started(io: Io, takeOverAt: number) {
  const control = new PersonControl();
  const close = new AbortController();
  const guards: Promise<void>[] = [];
  const action = control.run(undefined, (signal) => keep(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
  action.catch(() => undefined);
  setTimeout(() => { control.onControl("you")?.catch(() => undefined); }, takeOverAt);
  return { control, close, guards };
}

describe("the focus guard after it gives the keyboard back", () => {
  it("restores again when the same app window takes the keyboard again before the guard's next look", async () => {
    const { io, state, restores } = display({ stealAfter: 10 });
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.guards).toHaveLength(1);
    expect(restores).toEqual([]);
    state.active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    // "9" took the keyboard 10 ms after that restore; the next look finds it active again and the guard restores once more.
    await vi.advanceTimersByTimeAsync(150);
    expect(restores.length).toBeGreaterThanOrEqual(2);
    expect(new Set(restores.map((restore) => restore.window))).toEqual(new Set(["1"]));
    // Each restore after the first follows a look that found "9" active again, one poll or more later.
    for (let i = 1; i < restores.length; i += 1) expect(restores[i]!.at - restores[i - 1]!.at).toBeGreaterThanOrEqual(90);
    state.steals = false;
    await vi.advanceTimersByTimeAsync(150);
    const count = restores.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(state.active).toBe("1");
    expect(restores).toHaveLength(count);
    run.close.abort();
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not repeat a restore that leaves the app window active, and paces its looks with the poll", async () => {
    const { io, state, restores, looks } = display({ stealAfter: 10, restoreMoves: false });
    state.steals = false;
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.guards).toHaveLength(1);
    const before = looks();
    state.active = "9";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    // About one look per 100 ms poll, plus the one right after the restore.
    expect(looks() - before).toBeLessThanOrEqual(12);
    run.close.abort();
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives the keyboard back before the person's first input goes on when the same app window took it again after a restore", async () => {
    const { io, state, restores } = display({ stealAfter: 10 });
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.guards).toHaveLength(1);
    state.active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(state.active).toBe("9");
    state.steals = false;
    // The person's input comes before the guard's next paced look: it waits for one more look and its restore.
    const relayed = Promise.resolve(run.control.onPersonInput()).then(() => state.active);
    await vi.advanceTimersByTimeAsync(0);
    expect(await relayed).toBe("1");
    expect(restores).toHaveLength(2);
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
  });
});
