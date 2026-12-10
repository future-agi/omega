import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startKeepingFocus } from "./desktop-state.js";
import { PersonControl } from "./xdotool-input.js";

/**
 * The focus guard an app start leaves after Take over tells the person's own new windows from the app's. A window that was not visible
 * before the start but belongs to the process of one of the person's windows (its `_NET_WM_PID`, read by `xdotool getwindowpid`) is
 * theirs, a dialog of their own browser say, so the guard leaves the keyboard with it; a window whose pid cannot be read counts as the
 * app's. The pids are read only for a window the guard is about to take the keyboard back from.
 *
 * Scripted: the desktop's xdotool answers (`active`, `windows`, `pid`) are functions of the fake clock, and Take over is the real {@link PersonControl}.
 */
type Io = Parameters<typeof startKeepingFocus>[0] & { windows(): Promise<ReadonlySet<string>>; pid(window: string): Promise<string | undefined> };
type Guard = { readonly stop: AbortSignal; track(running: Promise<void>): void };
const keep = startKeepingFocus as (io: Io, signal: AbortSignal, guard?: Guard) => Promise<void>;

let t0 = 0;
const at = () => Date.now() - t0;
beforeEach(() => { vi.useFakeTimers(); t0 = Date.now(); });
afterEach(() => { vi.useRealTimers(); });

function scripted(
  active: () => string | undefined | Promise<string | undefined>,
  options: { readonly windows?: readonly string[]; readonly pids?: Readonly<Record<string, string>>; readonly start?: () => Promise<unknown> } = {}
) {
  const restores: { readonly window: string | undefined; readonly at: number }[] = [];
  const pidReads: { readonly window: string; readonly at: number }[] = [];
  let looks = 0;
  const io: Io = {
    active: async () => { looks += 1; return active(); },
    start: async () => options.start?.(),
    restore: async (window) => { restores.push({ window, at: at() }); },
    windows: async () => new Set(options.windows ?? ["1"]),
    pid: async (window) => { pidReads.push({ window, at: at() }); return options.pids?.[window]; }
  };
  return { io, restores, pidReads, looks: () => looks };
}

/** Runs an app start under `control` the way a desktop does, with a guard the test can stop; Take over comes at `takeOverAt` ms. */
function started(io: Io, takeOverAt: number) {
  const control = new PersonControl();
  const close = new AbortController();
  const guards: Promise<void>[] = [];
  let settled: "pending" | "resolved" | "rejected" = "pending";
  let error: unknown;
  const action = control.run(undefined, (signal) => keep(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
  action.then(() => { settled = "resolved"; }, (caught: unknown) => { settled = "rejected"; error = caught; });
  let taking: Promise<void> | undefined;
  let answer: "pending" | "resolved" | "rejected" = "pending";
  setTimeout(() => {
    taking = control.onControl("you");
    taking?.then(() => { answer = "resolved"; }, () => { answer = "rejected"; });
  }, takeOverAt);
  return { control, close, guards, settled: () => settled, error: () => error, answer: () => answer };
}

describe("the focus guard tells the person's own new windows from the app's by their process", () => {
  it("leaves the keyboard with a new window of a process the person's windows belong to, and takes it back from the app's", async () => {
    let active = "1";
    // 1 and 2 are the person's (a browser, pid 100, and a terminal, pid 200); 9 is a dialog of their browser; 8 is the app's; 7 has no pid.
    const { io, restores, pidReads } = scripted(() => active, { windows: ["1", "2"], pids: { "1": "100", "2": "200", "9": "100", "8": "300" } });
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.settled()).toBe("rejected");
    expect(run.guards).toHaveLength(1);
    // No pid is read while the person's windows have the keyboard.
    expect(pidReads).toEqual([]);
    active = "9";
    await vi.advanceTimersByTimeAsync(300);
    expect(restores).toEqual([]);
    // The app's window takes the keyboard: it goes back to the dialog, the person's window last seen active.
    active = "8";
    await vi.advanceTimersByTimeAsync(200);
    expect(restores.map((restore) => restore.window)).toEqual(["9"]);
    active = "7";
    await vi.advanceTimersByTimeAsync(200);
    expect(restores.map((restore) => restore.window)).toEqual(["9", "9"]);
    expect(new Set(pidReads.map((read) => read.window))).toEqual(new Set(["9", "1", "8", "7", "2"]));
    run.close.abort();
    await Promise.all(run.guards);
  });

  it("reads no pid once the guard stopped, and a pid read still running at the stop holds the desktop's stop until it settles", async () => {
    let active = "1";
    let finish: ((pid: string | undefined) => void) | undefined;
    const { io, restores, pidReads } = scripted(() => active, { windows: ["1"] });
    io.pid = async (window) => { pidReads.push({ window, at: at() }); return new Promise((resolve) => { finish = resolve; }); };
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(pidReads.map((read) => read.window)).toEqual(["9"]);
    run.close.abort();
    let ended = false;
    const ending = Promise.all(run.guards).then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(300);
    expect(ended).toBe(false);
    finish?.("100");
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(true);
    await ending;
    expect(pidReads.map((read) => read.window)).toEqual(["9"]);
    expect(restores).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("an app start command that hangs", () => {
  it("holds the action, and the Take over that waits for it, no longer than 3 s from the action's start, and leaves the focus guard running", async () => {
    let active = "1";
    const { io, restores } = scripted(() => active, { start: () => new Promise(() => undefined) });
    const run = started(io, 500);
    await vi.advanceTimersByTimeAsync(2_990);
    expect(run.settled()).toBe("pending");
    expect(run.answer()).toBe("pending");
    await vi.advanceTimersByTimeAsync(20);
    expect(run.settled()).toBe("rejected");
    expect(run.error()).toMatchObject({ reason: "person_in_control" });
    await vi.advanceTimersByTimeAsync(0);
    expect(run.answer()).toBe("resolved");
    // The app's window maps once the hung start gets through: the guard gives the keyboard back.
    expect(run.guards).toHaveLength(1);
    active = "9";
    await vi.advanceTimersByTimeAsync(200);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    run.close.abort();
    await Promise.all(run.guards);
  });

  it("ends at once on a Take over that comes after 3 s from the action's start", async () => {
    const { io } = scripted(() => "1", { start: () => new Promise(() => undefined) });
    const run = started(io, 4_000);
    await vi.advanceTimersByTimeAsync(3_990);
    expect(run.settled()).toBe("pending");
    await vi.advanceTimersByTimeAsync(20);
    expect(run.settled()).toBe("rejected");
    expect(run.error()).toMatchObject({ reason: "person_in_control" });
    await vi.advanceTimersByTimeAsync(0);
    expect(run.answer()).toBe("resolved");
    run.close.abort();
    await Promise.all(run.guards);
  });

  it("still fails the action with the start's own error when the start fails after 3 s", async () => {
    let fail: (error: Error) => void = () => undefined;
    const { io } = scripted(() => "1", { start: () => new Promise((_, reject) => { fail = reject; }) });
    const run = started(io, 60_000);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(run.settled()).toBe("pending");
    fail(new Error("the app did not start"));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.settled()).toBe("rejected");
    expect(run.error()).toMatchObject({ message: "the app did not start" });
    await vi.advanceTimersByTimeAsync(60_000);
  });
});

describe("the focus guard's transition to slower polling", () => {
  it("restores by five seconds when a window maps in the last fast poll interval", async () => {
    let active = "1";
    const looksAt: number[] = [];
    const { io, restores } = scripted(() => { looksAt.push(at()); return active; });
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(5_040);
    expect(run.guards).toHaveLength(1);
    // Five seconds after Take over is 5.1 s. A window that maps just before then still gets the fast response.
    active = "9";
    await vi.advanceTimersByTimeAsync(60);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    expect(restores[0]!.at).toBeGreaterThanOrEqual(5_040);
    const fastLooks = looksAt.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(looksAt.length).toBeGreaterThan(fastLooks);
    expect(looksAt.length - fastLooks).toBeLessThan(20);
    run.close.abort();
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes no more looks once the guard was stopped by Hand back", async () => {
    let active = "1";
    const looksAt: number[] = [];
    const { io, restores } = scripted(() => { looksAt.push(at()); return active; });
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(5_040);
    active = "9";
    expect(run.control.onControl("agent")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(run.guards);
    expect(restores).toEqual([]);
    expect(looksAt.filter((look) => look >= 5_040)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the focus guard's pid reads", () => {
  it("reads the pids of the person's windows at once, so taking the keyboard back costs two reads' time however many windows the person has", async () => {
    let active = "1";
    const { io, restores, pidReads } = scripted(() => active, { windows: ["1", "2", "3", "4"] });
    io.pid = async (window) => {
      pidReads.push({ window, at: at() });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return window === "9" ? "900" : `${window}00`;
    };
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    active = "9";
    await vi.advanceTimersByTimeAsync(400);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    const first = pidReads[0]!.at;
    expect(pidReads.filter((read) => read.window !== "9").map((read) => read.at - first)).toEqual([50, 50, 50, 50]);
    expect(restores[0]!.at - first).toBe(100);
    run.close.abort();
    await Promise.all(run.guards);
  });
});
