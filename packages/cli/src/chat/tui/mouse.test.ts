import { describe, expect, it } from "vitest";
import {
  MARKING_DISABLE,
  MARKING_ENABLE,
  MOUSE_DISABLE,
  MOUSE_ENABLE,
  WHEEL_LINE_STEP,
  parseMouseEvent,
  type MouseEvent,
} from "./mouse.js";

/** Build a raw SGR mouse report (`ESC [ < btn ; col ; row M|m`). */
function sgr(btn: number, col: number, row: number, press: boolean): string {
  return `\x1b[<${btn};${col};${row}${press ? "M" : "m"}`;
}

describe("MOUSE_ENABLE / MOUSE_DISABLE (escape strings)", () => {
  it("lists and pages do not ask for the moves of a held button, the chat that marks text does", () => {
    expect(MOUSE_ENABLE + MOUSE_DISABLE).not.toContain("1002");
    expect(MARKING_ENABLE).toContain("\x1b[?1002h");
    expect(MARKING_DISABLE).toContain("\x1b[?1002l");
  });

  it("enable turns on button (1000) + SGR-coordinate (1006) reporting", () => {
    expect(MOUSE_ENABLE).toContain("\x1b[?1000h");
    expect(MOUSE_ENABLE).toContain("\x1b[?1006h");
  });

  it("disable is the exact inverse, so it can never leave a mode half-on at the prompt", () => {
    expect(MOUSE_DISABLE).toContain("\x1b[?1000l");
    expect(MOUSE_DISABLE).toContain("\x1b[?1006l");
    // Same two mode numbers, both set to low (l) — no code enabled by ENABLE is left un-disabled.
    const enabled = [...MOUSE_ENABLE.matchAll(/\?(\d+)h/g)].map((m) => m[1]).sort();
    const disabled = [...MOUSE_DISABLE.matchAll(/\?(\d+)l/g)].map((m) => m[1]).sort();
    expect(disabled).toEqual(enabled);
  });
});

describe("parseMouseEvent — wheel", () => {
  it("decodes wheel up (64) and wheel down (65)", () => {
    expect(parseMouseEvent(sgr(64, 10, 5, true))).toEqual({ kind: "wheel-up" });
    expect(parseMouseEvent(sgr(65, 10, 5, true))).toEqual({ kind: "wheel-down" });
  });

  it("decodes wheel with a modifier held (e.g. shift +4, ctrl +16) — direction still reads", () => {
    expect(parseMouseEvent(sgr(64 + 16, 3, 3, true))).toEqual({ kind: "wheel-up" });
    expect(parseMouseEvent(sgr(65 + 4, 3, 3, true))).toEqual({ kind: "wheel-down" });
  });

  it("ignores horizontal tilt wheels (66/67) rather than guessing a vertical direction", () => {
    expect(parseMouseEvent(sgr(66, 1, 1, true))).toBeUndefined();
    expect(parseMouseEvent(sgr(67, 1, 1, true))).toBeUndefined();
  });
});

describe("parseMouseEvent — clicks", () => {
  it("decodes a left-button press with its 1-based coordinates", () => {
    expect(parseMouseEvent(sgr(0, 12, 7, true))).toEqual({
      kind: "click",
      button: "left",
      col: 12,
      row: 7,
    });
  });

  it("decodes middle (1) and right (2) buttons", () => {
    const mid = parseMouseEvent(sgr(1, 4, 4, true)) as Extract<MouseEvent, { kind: "click" }>;
    const right = parseMouseEvent(sgr(2, 4, 4, true)) as Extract<MouseEvent, { kind: "click" }>;
    expect(mid.button).toBe("middle");
    expect(right.button).toBe("right");
  });

  it("drops the RELEASE half of a click, so one physical click fires exactly once", () => {
    expect(parseMouseEvent(sgr(0, 12, 7, true))).toMatchObject({ kind: "click" });
    expect(parseMouseEvent(sgr(0, 12, 7, false))).toBeUndefined();
  });

  it("drops drag-motion reports (bit 32) — dragging is not a discrete selection", () => {
    expect(parseMouseEvent(sgr(0 + 32, 5, 5, true))).toBeUndefined();
  });
});

describe("parseMouseEvent — tolerance + rejection", () => {
  it("accepts the sequence with the leading ESC already stripped (how Ink delivers it)", () => {
    expect(parseMouseEvent("[<64;10;5M")).toEqual({ kind: "wheel-up" });
    expect(parseMouseEvent("[<0;3;9M")).toMatchObject({ kind: "click", button: "left", col: 3, row: 9 });
  });

  it("returns undefined for ordinary keystrokes and near-misses", () => {
    expect(parseMouseEvent("j")).toBeUndefined();
    expect(parseMouseEvent("\r")).toBeUndefined();
    expect(parseMouseEvent("\x1b[A")).toBeUndefined(); // an arrow key, not a mouse report
    expect(parseMouseEvent("[<64;10;5")).toBeUndefined(); // truncated (no terminator)
    expect(parseMouseEvent("[<64;10;5X")).toBeUndefined(); // wrong terminator
    expect(parseMouseEvent("")).toBeUndefined();
    expect(parseMouseEvent(undefined)).toBeUndefined();
  });
});

describe("WHEEL_LINE_STEP", () => {
  it("is a small positive step (a few lines, not a page)", () => {
    expect(WHEEL_LINE_STEP).toBeGreaterThan(0);
    expect(WHEEL_LINE_STEP).toBeLessThan(10);
  });
});
