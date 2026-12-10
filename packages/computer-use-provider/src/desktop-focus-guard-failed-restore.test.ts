import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { focusArguments, startKeepingFocus } from "./desktop-state.js";
import { PersonControl } from "./xdotool-input.js";

/**
 * A focus restore after Take over can fail (the command exits nonzero or the run rejects), and an app window can take the keyboard
 * again between a restore that worked and the guard's look right after it. A failed restore clears the X input focus and a later look
 * tries the person's window again; a confirmed restore followed by a look that finds the app's window again restores once more.
 *
 * Scripted: the desktop's xdotool answers are command results with an exit code, and Take over is the real {@link PersonControl}.
 */
type Io = Parameters<typeof startKeepingFocus>[0];
type Guard = { readonly stop: AbortSignal; track(running: Promise<void>): void };
const keep = startKeepingFocus as (io: Io, signal: AbortSignal, guard?: Guard) => Promise<void>;
type Result = { readonly code: number };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function started(io: Io, takeOverAt: number) {
  const control = new PersonControl();
  const close = new AbortController();
  const guards: Promise<void>[] = [];
  const action = control.run(undefined, (signal) => keep(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
  action.catch(() => undefined);
  setTimeout(() => { control.onControl("you")?.catch(() => undefined); }, takeOverAt);
  return { control, close, guards, action };
}

const failures: readonly (readonly [string, () => Promise<Result>])[] = [
  ["exits nonzero", async () => ({ code: 1 })],
  ["rejects", async () => { throw new Error("the display is busy"); }]
];

function displayWithFailedRestore(fail: () => Promise<Result>) {
  const display = { active: "1", keyboard: "1", pointer: "1" };
  const commands: string[][] = [];
  const runner = async (args: string[]): Promise<Result> => {
    commands.push(args);
    if (args[0] === "windowactivate") return fail();
    // Focusing the root can still send keys to the app under the pointer. X11 None discards keys
    // without changing the active client reported by the window manager.
    display.keyboard = args[0] === "windowfocus" && args[1] === "0" ? "0" : display.pointer;
    return { code: 0 };
  };
  const focusApp = () => { display.active = display.keyboard = display.pointer = "9"; };
  const io: Io = {
    active: async () => display.active,
    start: async () => undefined,
    restore: (window) => runner(focusArguments(window)),
    windows: async () => new Set(["1"])
  };
  return { display, commands, focusApp, io };
}

describe("a focus restore of the guard that fails", () => {
  it.each(failures)("clears input focus when it %s, and tries the person's window again at a later look", async (_, fail) => {
    const { display, commands, focusApp, io } = displayWithFailedRestore(fail);
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.guards).toHaveLength(1);
    focusApp();
    await vi.advanceTimersByTimeAsync(100);
    expect(commands).toEqual([["windowactivate", "1"], ["windowfocus", "0"]]);
    expect(display.keyboard).toBe("0");
    await vi.advanceTimersByTimeAsync(1_000);
    const tries = commands.filter(([command, id]) => command === "windowactivate" && id === "1").length;
    expect(tries).toBeGreaterThanOrEqual(2);
    // Bounded by the poll: no more than two tries of the person's window per 100 ms look.
    expect(tries).toBeLessThanOrEqual(2 * 12);
    run.close.abort();
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a focus restore of the guard that worked", () => {
  it("restores again when the app's window takes the keyboard back before the look right after it", async () => {
    const state = { active: "1" as string | undefined, retakes: 1 };
    const restores: (string | undefined)[] = [];
    const io: Io = {
      active: async () => state.active,
      start: async () => undefined,
      restore: async (window) => {
        restores.push(window);
        state.active = window;
        // The app's window activates itself again as the restore lands.
        if (state.retakes > 0) { state.retakes -= 1; state.active = "9"; }
        return { code: 0 };
      },
      windows: async () => new Set(["1"])
    };
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.guards).toHaveLength(1);
    state.active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores).toEqual(["1", "1"]);
    expect(state.active).toBe("1");
    run.close.abort();
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the focus restore of an app start that fails", () => {
  it.each(failures)("clears input focus when it %s", async (_, fail) => {
    const { display, commands, focusApp, io } = displayWithFailedRestore(fail);
    const run = started({ active: io.active, restore: io.restore, start: async () => { setTimeout(focusApp, 200); } }, 100);
    const outcome = run.action.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(400);
    expect(await outcome).toMatchObject({ reason: "person_in_control" });
    expect(commands).toEqual([["windowactivate", "1"], ["windowfocus", "0"]]);
    expect(display.keyboard).toBe("0");
    expect(vi.getTimerCount()).toBe(0);
  });
});
