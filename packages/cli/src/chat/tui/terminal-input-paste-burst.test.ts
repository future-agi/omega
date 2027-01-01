import { describe, expect, it, vi } from "vitest";
import {
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  FOCUS_REPORTING_DISABLE,
  FOCUS_REPORTING_ENABLE,
  PASTE_BURST_ACTIVE_IDLE_MS,
  PASTE_BURST_CHAR_INTERVAL_MS,
  PASTE_BURST_ENTER_SUPPRESS_MS,
  createPasteBurstStateMachine,
  createPasteDecoder,
  createTerminalReplyFilter,
  disableFocusReporting,
  enableFocusReporting,
  parseTerminalFocusEvent,
} from "./terminal-input.js";

describe("Unbracketed PasteBurst timing state machine", () => {
  it("suppresses premature Enter submit on rapid unbracketed multi-line paste over SSH/Windows", () => {
    let now = 1_000;
    const burst = createPasteBurstStateMachine({ now: () => now });
    const emitted: unknown[] = [];

    // Rapid unbracketed chars arriving 2ms apart with embedded Enter (`\r`)
    for (const ch of "line1") {
      emitted.push(...burst.onChar(ch, now));
      now += 2;
    }
    expect(burst.isActive(now)).toBe(true);
    expect(burst.shouldSuppressEnter(now)).toBe(true);

    // First `\r` arrives mid-burst: MUST NOT submit!
    const enter1 = burst.onEnter(now);
    expect(enter1).toEqual([{ kind: "hold" }]);
    now += 2;

    for (const ch of "line2") {
      emitted.push(...burst.onChar(ch, now));
      now += 2;
    }
    expect(burst.onEnter(now)).toEqual([{ kind: "hold" }]);
    now += 2;
    for (const ch of "line3") {
      emitted.push(...burst.onChar(ch, now));
      now += 2;
    }

    // Wait past activeIdleMs -> flushes assembled unmarked paste
    now += PASTE_BURST_ACTIVE_IDLE_MS + 5;
    const flushed = burst.flushIfDue(now);
    expect(flushed).toEqual([{ kind: "paste", text: "line1\nline2\nline3", unmarked: true }]);

    // Even right after flush (still inside enterSuppressMs window), Enter becomes newline, never submit!
    expect(burst.shouldSuppressEnter(now)).toBe(true);
    expect(burst.onEnter(now)).toEqual([{ kind: "newline" }]);

    // After enterSuppressMs expires, intentional human Enter submits cleanly
    now += PASTE_BURST_ENTER_SUPPRESS_MS + 20;
    expect(burst.shouldSuppressEnter(now)).toBe(false);
    expect(burst.onEnter(now)).toEqual([{ kind: "submit" }]);
  });

  it("lets normal human typing pass through and submit on Enter without delay", () => {
    let now = 1_000;
    const burst = createPasteBurstStateMachine({ now: () => now });

    // Human types 'h', pauses 80ms, types 'i', pauses 90ms, presses Enter
    expect(burst.onChar("h", now)).toEqual([{ kind: "hold" }]);
    now += PASTE_BURST_CHAR_INTERVAL_MS + 60;
    expect(burst.onChar("i", now)).toEqual([{ kind: "passthrough", text: "h" }, { kind: "hold" }]);
    now += PASTE_BURST_CHAR_INTERVAL_MS + 70;
    expect(burst.onEnter(now)).toEqual([{ kind: "passthrough", text: "i" }, { kind: "submit" }]);
  });

  it("passes non-ASCII / IME characters through immediately without tentative hold", () => {
    const burst = createPasteBurstStateMachine({ now: () => 5_000 });
    expect(burst.onChar("你", 5_000)).toEqual([{ kind: "passthrough", text: "你" }]);
  });
});

describe("Terminal focus-in (ESC[I) and focus-out (ESC[O) parsing", () => {
  it("recognizes exact focus sequences, drops them cleanly by default, and emits/notifies when opted in", () => {
    expect(parseTerminalFocusEvent(FOCUS_IN_SEQUENCE)).toBe("focus-in");
    expect(parseTerminalFocusEvent(FOCUS_OUT_SEQUENCE)).toBe("focus-out");
    expect(parseTerminalFocusEvent("[I")).toBeUndefined();

    // Default decoder strips focus reports without leaking text or triggering legacy submit fallback
    const onFocusIn = vi.fn();
    const onFocusOut = vi.fn();
    const safeDecoder = createPasteDecoder({ onFocusIn, onFocusOut });
    expect(safeDecoder.push(FOCUS_IN_SEQUENCE)).toEqual([]);
    expect(safeDecoder.push(FOCUS_OUT_SEQUENCE)).toEqual([]);
    expect(safeDecoder.push(`abc${FOCUS_IN_SEQUENCE}def`)).toEqual([
      { kind: "text", text: "abc" },
      { kind: "text", text: "def" },
    ]);
    expect(onFocusIn).toHaveBeenCalledTimes(2);
    expect(onFocusOut).toHaveBeenCalledTimes(1);

    // Explicit opt-in emits typed focus events in the stream
    const eventDecoder = createPasteDecoder({ emitFocusEvents: true });
    expect(eventDecoder.push(FOCUS_IN_SEQUENCE)).toEqual([{ kind: "focus-in" }]);
    expect(eventDecoder.push(FOCUS_OUT_SEQUENCE)).toEqual([{ kind: "focus-out" }]);
    expect(eventDecoder.push(`abc${FOCUS_IN_SEQUENCE}def`)).toEqual([
      { kind: "text", text: "abc" },
      { kind: "focus-in" },
      { kind: "text", text: "def" },
    ]);
  });

  it("intercepts focus-in and focus-out in TerminalReplyFilter without leaking into composer text", () => {
    const onFocusIn = vi.fn();
    const onFocusOut = vi.fn();
    const filter = createTerminalReplyFilter({ onFocusIn, onFocusOut });

    expect(filter.filter(FOCUS_IN_SEQUENCE)).toBeUndefined();
    expect(filter.filter(FOCUS_OUT_SEQUENCE)).toBeUndefined();
    expect(filter.filter(`x${FOCUS_IN_SEQUENCE}y`)).toBe("xy");
    expect(onFocusIn).toHaveBeenCalledTimes(2);
    expect(onFocusOut).toHaveBeenCalledTimes(1);
  });

  it("writes DECSET 1004 enable/disable control sequences cleanly", () => {
    const writes: string[] = [];
    const output = { isTTY: true, write: (v: string) => writes.push(v) };
    enableFocusReporting(output);
    disableFocusReporting(output);
    expect(writes).toEqual([FOCUS_REPORTING_ENABLE, FOCUS_REPORTING_DISABLE]);
  });
});
