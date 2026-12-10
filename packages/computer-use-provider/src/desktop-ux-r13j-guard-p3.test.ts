import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startKeepingFocus } from "./desktop-state.js";
import { RfbClientInput } from "./rfb-client-input.js";
import { PersonControl } from "./xdotool-input.js";

/**
 * Two edges of the focus guard and of the reading of the person's input:
 * - A focus restore of the guard's that is still running when the person's first input comes: the input waits (for at most 1 s) for the
 *   restore and one more look, so it lands on the person's window. A restore that outlasts that wait must not stand: the keyboard could
 *   move after the person's input. Once it settles the guard gives the keyboard to the screen, so keys go to the window under the pointer.
 * - noVNC sends a 7-byte extended PointerEvent (the marker bit 128 of the mask set, one more byte of buttons) once the server takes its
 *   extended mouse buttons pseudo-encoding (-316), which the client lists in SetEncodings. The reader measures it as 7 bytes, so it keeps
 *   its place, and counts it as the person's input; without -316 listed, bit 128 is a button of the 6-byte form.
 */

const HANDSHAKE = Buffer.concat([Buffer.from("RFB 003.008\n", "latin1"), Buffer.from([2]), Buffer.alloc(16, 7), Buffer.from([1])]);
const key = (down: boolean) => { const bytes = Buffer.alloc(8); bytes[0] = 4; bytes[1] = down ? 1 : 0; bytes.writeUInt32BE(0x61, 4); return bytes; };
const pointer = (mask: number) => { const bytes = Buffer.alloc(6); bytes[0] = 5; bytes[1] = mask; return bytes; };
/** noVNC's extended PointerEvent: the low mask bits with the marker bit 128 set, x, y, then the higher button bits. */
const extendedPointer = (low: number, high: number) => { const bytes = Buffer.alloc(7); bytes[0] = 5; bytes[1] = (low & 0x7f) | 0x80; bytes.writeUInt16BE(300, 2); bytes.writeUInt16BE(200, 4); bytes[6] = high; return bytes; };
const setEncodings = (encodings: readonly number[]) => {
  const bytes = Buffer.alloc(4 + 4 * encodings.length); bytes[0] = 2; bytes.writeUInt16BE(encodings.length, 2);
  encodings.forEach((encoding, index) => bytes.writeInt32BE(encoding, 4 + 4 * index));
  return bytes;
};
const EXTENDED_MOUSE_BUTTONS = -316;

describe("the reading of noVNC's extended PointerEvent", () => {
  it("measures the 7-byte form once the client listed the extended mouse buttons encoding, and keeps its place", () => {
    const input = new RfbClientInput();
    expect(input.read(Buffer.concat([HANDSHAKE, setEncodings([0, 7, EXTENDED_MOUSE_BUTTONS, -223])]))).toBe(0);
    expect(input.read(Buffer.concat([extendedPointer(0, 1), extendedPointer(0, 0), key(false), key(true)]))).toBe(3);
    expect(input.lost).toBe(false);
    // The 6-byte form still comes for a mask with no higher button: noVNC clears the marker bit then.
    expect(input.read(Buffer.concat([pointer(0), key(false)]))).toBe(1);
    expect(input.lost).toBe(false);
  });

  it("reads the 7-byte form split across reads, byte by byte", () => {
    const input = new RfbClientInput();
    input.read(Buffer.concat([HANDSHAKE, setEncodings([EXTENDED_MOUSE_BUTTONS])]));
    let counted = 0;
    for (const byte of Buffer.concat([extendedPointer(1, 2), key(false), key(true)])) counted += input.read(Buffer.from([byte]));
    expect(counted).toBe(2);
    expect(input.lost).toBe(false);
  });

  it("reads bit 128 as a button of the 6-byte form when the client did not list the encoding", () => {
    const input = new RfbClientInput();
    input.read(Buffer.concat([HANDSHAKE, setEncodings([0, 7])]));
    expect(input.read(Buffer.concat([pointer(0x80), key(false), key(true)]))).toBe(2);
    expect(input.lost).toBe(false);
  });
});

describe("a focus restore of the guard's still running at the person's first input", () => {
  let t0 = 0;
  const at = () => Date.now() - t0;
  beforeEach(() => { vi.useFakeTimers(); t0 = Date.now(); });
  afterEach(() => { vi.useRealTimers(); });

  it("holds the input while it runs and for one more look of the guard: the restore stands and the guard ends", async () => {
    let active = "1";
    const restores: (string | undefined)[] = [];
    let finish: () => void = () => undefined;
    const io = {
      active: async () => active,
      start: async () => undefined,
      restore: (window: string | undefined) => {
        restores.push(window);
        return new Promise<void>((resolve) => { finish = () => { active = window ?? active; resolve(); }; });
      },
      windows: async () => new Set(["1"])
    };
    const control = new PersonControl();
    const close = new AbortController();
    const guards: Promise<void>[] = [];
    const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
    action.catch(() => undefined);
    setTimeout(() => { void control.onControl("you"); }, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores).toEqual(["1"]);
    let landed: string | undefined;
    void control.onPersonInput().then(() => { landed = active; });
    await vi.advanceTimersByTimeAsync(300);
    expect(landed).toBeUndefined();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(landed).toBe("1");
    await Promise.all(guards);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(restores).toEqual(["1"]);
    expect(vi.getTimerCount()).toBe(0);
    close.abort();
  });

  it("does not stand when it outlasts the input's 1 s wait: once it settles the keyboard goes to the window under the person's pointer, and nothing more runs", async () => {
    let active = "1";
    const restores: { readonly window: string | undefined; readonly at: number }[] = [];
    let finish: () => void = () => undefined;
    const io = {
      active: async () => active,
      start: async () => undefined,
      restore: (window: string | undefined) => {
        restores.push({ window, at: at() });
        // The guard's restore hangs until the test lets it finish; the start's own restore does not run here (the app maps after the start).
        return new Promise<void>((resolve) => { finish = resolve; });
      },
      windows: async () => new Set(["1"])
    };
    const control = new PersonControl();
    const close = new AbortController();
    const guards: Promise<void>[] = [];
    const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
    action.catch(() => undefined);
    setTimeout(() => { void control.onControl("you"); }, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(guards).toHaveLength(1);
    // The app's window maps and takes the keyboard; the guard's restore starts and is still running when the person's input lands.
    active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    void control.onPersonInput();
    await vi.advanceTimersByTimeAsync(1_010);
    finish();
    await vi.advanceTimersByTimeAsync(10);
    // The restore that ran is undone: the keyboard goes to the screen, so keys go to the window under the pointer.
    expect(restores.map((restore) => restore.window)).toEqual(["1", undefined]);
    finish();
    await Promise.all(guards);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(restores.map((restore) => restore.window)).toEqual(["1", undefined]);
    expect(vi.getTimerCount()).toBe(0);
    close.abort();
  });

  it("is not undone when the guard stopped at Hand back or at the desktop's stop instead", async () => {
    for (const end of ["hand-back", "stop"] as const) {
      let active = "1";
      const restores: (string | undefined)[] = [];
      let finish: () => void = () => undefined;
      const io = {
        active: async () => active,
        start: async () => undefined,
        restore: (window: string | undefined) => { restores.push(window); return new Promise<void>((resolve) => { finish = resolve; }); },
        windows: async () => new Set(["1"])
      };
      const control = new PersonControl();
      const close = new AbortController();
      const guards: Promise<void>[] = [];
      const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
      action.catch(() => undefined);
      setTimeout(() => { void control.onControl("you"); }, 100);
      await vi.advanceTimersByTimeAsync(2_100);
      active = "9";
      await vi.advanceTimersByTimeAsync(150);
      expect(restores).toEqual(["1"]);
      if (end === "hand-back") control.onControl("agent");
      else close.abort();
      await vi.advanceTimersByTimeAsync(10);
      finish();
      await Promise.all(guards);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(restores).toEqual(["1"]);
      close.abort();
    }
  });
});
