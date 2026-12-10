import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startKeepingFocus } from "./desktop-state.js";
import { RfbClientInput } from "./rfb-client-input.js";
import { InputReleases, PersonControl } from "./xdotool-input.js";

/**
 * Edges of the focus guard and of the press reading:
 * - The window an app start took the keyboard back from is the app's for the whole guard, whatever its process; and when it shares its
 *   process with one of the person's windows, a process tells nothing apart, so no new window counts as the person's by its process.
 * - Once the press reading has lost its place in the client's bytes, every later chunk counts as a press, so a Take over after the loss
 *   still ends its guard at the person's first input.
 * - A message longer than the bridge buffers is not held: the reading ends there (which counts as a press).
 * - A wheel step is the person's input, as every pointer event is: the desktop's focus follows the pointer.
 * - A Take over refused while the desktop's input is unknown says the desktop can't be handed over, even when a release is also unconfirmed.
 */

const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([2]), Buffer.alloc(16, 7), Buffer.from([1])]);
const key = (down: boolean) => { const bytes = Buffer.alloc(8); bytes[0] = 4; bytes[1] = down ? 1 : 0; bytes.writeUInt32BE(0x61, 4); return bytes; };
const pointer = (mask: number) => { const bytes = Buffer.alloc(6); bytes[0] = 5; bytes[1] = mask; return bytes; };

describe("the press reading after it lost its place", () => {
  it("counts every later chunk as a press", () => {
    const input = new RfbClientInput();
    expect(input.read(Buffer.concat([HANDSHAKE, Buffer.from([99, 0, 0, 0])]))).toBe(1);
    expect(input.read(pointer(0))).toBe(1);
    expect(input.read(key(true))).toBe(1);
    expect(input.read(Buffer.alloc(0))).toBe(0);
  });

  it("does not hold a message longer than the bridge buffers: the reading ends there", () => {
    const input = new RfbClientInput();
    input.read(HANDSHAKE);
    const cut = Buffer.alloc(8); cut[0] = 6; cut.writeInt32BE(0x7fffffff, 4);
    expect(input.read(cut)).toBe(1);
    expect(input.lost).toBe(true);
  });

  it("counts each wheel step as the person's input, and a button held with a wheel step as one", () => {
    const input = new RfbClientInput();
    input.read(HANDSHAKE);
    expect(input.read(Buffer.concat([pointer(0x08), pointer(0), pointer(0x10), pointer(0), pointer(0x20), pointer(0x40)]))).toBe(6);
    expect(input.read(pointer(0x09))).toBe(1);
    expect(input.lost).toBe(false);
  });
});

describe("a Take over while the desktop's input is unknown and a release is unconfirmed", () => {
  it("is refused as one that can't be handed over", async () => {
    const releases = new InputReleases();
    Object.defineProperty(releases, "unconfirmed", { get: () => true });
    (releases as unknown as { flush: () => Promise<void> }).flush = async () => { throw new Error("the display is gone"); };
    const control = new PersonControl({ releases, inputUnknown: () => true });
    await expect(control.onControl("you")).rejects.toMatchObject({ cannotHandOver: true });
  });
});

describe("the window an app start took the keyboard back from, during the focus guard", () => {
  let t0 = 0;
  const at = () => Date.now() - t0;
  beforeEach(() => { vi.useFakeTimers(); t0 = Date.now(); });
  afterEach(() => { vi.useRealTimers(); });

  /** `display.active` is the active window; a restore gives the keyboard to its window, as `windowactivate` does. */
  function started(display: { active: string }, pids: Readonly<Record<string, string>>) {
    const restores: (string | undefined)[] = [];
    const io = {
      active: async () => display.active,
      start: async () => undefined,
      restore: async (window: string | undefined) => { restores.push(window); if (window !== undefined) display.active = window; },
      windows: async () => new Set(["1", "2"]),
      pid: async (window: string) => pids[window]
    };
    const control = new PersonControl();
    const close = new AbortController();
    const guards: Promise<void>[] = [];
    const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
    action.catch(() => undefined);
    setTimeout(() => { control.onControl("you")?.catch(() => undefined); }, 100);
    return { restores, close, guards };
  }

  it("is the app's whatever its process: it loses the keyboard again when it takes it again, as does any new window once the app shares a process with the person's", async () => {
    // 1 (pid 100, the person's browser) and 2 (pid 200) are the person's. The start hands the URL to that browser, which maps 9, pid 100.
    const display = { active: "1" };
    const run = started(display, { "1": "100", "2": "200", "9": "100", "6": "100" });
    setTimeout(() => { display.active = "9"; }, 300);
    await vi.advanceTimersByTimeAsync(500);
    expect(run.restores).toEqual(["1"]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.guards).toHaveLength(1);
    // The browser raises 9 again: it goes back to 1.
    display.active = "9";
    await vi.advanceTimersByTimeAsync(200);
    expect(run.restores).toEqual(["1", "1"]);
    // Another new window of the same process: the process tells nothing apart now, so it counts as the app's.
    display.active = "6";
    await vi.advanceTimersByTimeAsync(200);
    expect(run.restores).toEqual(["1", "1", "1"]);
    expect(at()).toBeLessThan(5_100);
    run.close.abort();
    await Promise.all(run.guards);
  });
});
