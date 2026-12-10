import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  PASTE_STALE_MS,
  createTerminalInputGuard,
  crashesInkKeyParser,
  installTerminalInputGuard,
  isCtrlCEvent,
  metaPunctuationAsKitty,
} from "./terminal-input-guard.js";

const ESC = "\u001b";

function guardAt(clock: { t: number }, onExit = vi.fn(), onArmed = vi.fn()) {
  return {
    guard: createTerminalInputGuard({ exitWindowMs: 1_500, onExit, onArmed, now: () => clock.t }),
    onExit,
    onArmed,
  };
}

describe("crashesInkKeyParser — the Ink 6.8 `input.startsWith` crash", () => {
  it.each([
    [`${ESC}[0m`],
    [`${ESC}[31m`],
    [`${ESC}[32m`],
    [`${ESC}[1;31m`],
    [`${ESC}[6n`],
    [`${ESC}[1;5P`], // Ctrl-F1 on xterm: a REAL key Ink cannot name
  ])("flags %j (ctrl bit set, no key name)", (sequence) => {
    expect(crashesInkKeyParser(sequence)).toBe(true);
  });

  it.each([
    [`${ESC}[A`],
    [`${ESC}[1;5D`], // Ctrl-Left: named, safe
    [`${ESC}[3;5~`], // Ctrl-Delete: named, safe
    [`${ESC}[200~`],
    [`${ESC}[201~`],
    [`${ESC}[1m`], // modifier 0 → no ctrl bit → no crash (dropped for another reason)
    [`${ESC}[<65;10;5M`], // SGR mouse wheel
    [`${ESC}[99;5u`], // kitty Ctrl-C
    [`${ESC}b`], // meta-b
    ["plain text"],
    ["\r"],
  ])("does not flag %j", (sequence) => {
    expect(crashesInkKeyParser(sequence)).toBe(false);
  });
});

describe("createTerminalInputGuard", () => {
  it("drops the sequences that crash Ink and SGR colour codes, and passes real keys", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[31m`)).toBeUndefined();
    expect(guard.filter(`${ESC}[1m`)).toBeUndefined();
    expect(guard.filter(`${ESC}[6n`)).toBeUndefined();
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
    expect(guard.filter(`${ESC}[<0;10;5m`)).toBe(`${ESC}[<0;10;5m`); // SGR mouse release is input
    expect(guard.filter("hello")).toBe("hello");
  });

  it("inside a bracketed paste drops EVERY escape sequence but keeps the text and both markers", () => {
    const clock = { t: 1_000 };
    const { guard } = guardAt(clock);
    const events = [`${ESC}[200~`, "red ", `${ESC}[31m`, "text", `${ESC}[0m`, " done", `${ESC}[A`, `${ESC}[201~`];
    const kept = events.map((event) => guard.filter(event)).filter((event) => event !== undefined);
    expect(kept).toEqual([`${ESC}[200~`, "red ", "text", " done", `${ESC}[201~`]);
    // After the paste, keys are keys again.
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
  });

  it("a paste whose end marker never arrives stops swallowing keys once the burst is over", () => {
    const clock = { t: 1_000 };
    const { guard } = guardAt(clock);
    guard.filter(`${ESC}[200~`);
    expect(guard.filter(`${ESC}[A`)).toBeUndefined(); // still inside the burst
    clock.t += PASTE_STALE_MS + 1;
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
  });

  it("the first Ctrl-C passes through and arms; a second inside the window is consumed and exits", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    expect(guard.filter("\u0003")).toBe("\u0003");
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    clock.t += 400;
    expect(guard.filter("\u0003")).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("disarm() turns the next Ctrl-C back into a first press (a handler used the last one to clear a draft)", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    expect(guard.filter("\u0003")).toBe("\u0003");
    guard.disarm();
    clock.t += 300;
    expect(guard.filter("\u0003")).toBe("\u0003"); // arms again, reaches the handlers
    expect(onExit).not.toHaveBeenCalled();
    expect(onArmed).toHaveBeenCalledTimes(2);
    clock.t += 300;
    expect(guard.filter("\u0003")).toBeUndefined(); // a real second press still exits
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("two Ctrl-C presses further apart than the window each only arm", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    guard.filter("\u0003");
    clock.t += 1_600;
    expect(guard.filter("\u0003")).toBe("\u0003");
    expect(onExit).not.toHaveBeenCalled();
    expect(onArmed).toHaveBeenCalledTimes(2);
  });

  it("offers mouse reports to onMouse; a consumed report reaches no handler, an unclaimed one passes", () => {
    const seen: string[] = [];
    let claim = true;
    const guard = createTerminalInputGuard({
      exitWindowMs: 1_500,
      onExit: vi.fn(),
      onMouse: (event) => { seen.push(event); return claim; },
      now: () => 1,
    });
    expect(guard.filter(`${ESC}[<64;10;5M`)).toBeUndefined();
    claim = false;
    expect(guard.filter(`${ESC}[<65;10;5M`)).toBe(`${ESC}[<65;10;5M`);
    expect(seen).toEqual([`${ESC}[<64;10;5M`, `${ESC}[<65;10;5M`]);
  });

  it("recognises the kitty-keyboard Ctrl-C report as Ctrl-C", () => {
    expect(isCtrlCEvent(`${ESC}[99;5u`)).toBe(true);
    expect(isCtrlCEvent("c")).toBe(false);
  });
});

describe("Option-as-Meta punctuation (⌥, ⌥. on an ESC-prefix terminal)", () => {
  it.each([
    [`${ESC}.`, `${ESC}[46;3u`],
    [`${ESC},`, `${ESC}[44;3u`],
    [`${ESC}<`, `${ESC}[60;3u`],
    [`${ESC}/`, `${ESC}[47;3u`],
  ])("rewrites %j to the kitty Alt report %j, which Ink reads as meta + the character", (event, kitty) => {
    expect(metaPunctuationAsKitty(event)).toBe(kitty);
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(event)).toBe(kitty);
  });

  it.each([
    [`${ESC}[`], // CSI introducer
    [`${ESC}]`], // OSC introducer
    [`${ESC}\\`], // string terminator
    [`${ESC}_`],
    [`${ESC}^`],
    [`${ESC}b`], // already meta in Ink (word motion)
    [`${ESC}1`],
    [`${ESC} `],
    [`${ESC}`],
    ["."],
    [`${ESC}[A`],
    [`${ESC}.x`],
  ])("leaves %j alone", (event) => {
    expect(metaPunctuationAsKitty(event)).toBeUndefined();
  });

  it("inside a bracketed paste the chord is clipboard content like any escape, and is dropped", () => {
    const { guard } = guardAt({ t: 1_000 });
    guard.filter(`${ESC}[200~`);
    expect(guard.filter(`${ESC}.`)).toBeUndefined();
  });
});

describe("installTerminalInputGuard", () => {
  it("filters input events, contains a throwing listener, and still runs the listeners after it", () => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    const errors: unknown[] = [];
    emitter.on("input", () => { throw new TypeError("Cannot read properties of undefined (reading 'startsWith')"); });
    emitter.on("input", (value: string) => { seen.push(value); });
    const uninstall = installTerminalInputGuard(emitter, guardAt({ t: 1 }).guard, (error) => errors.push(error));

    expect(() => emitter.emit("input", "a")).not.toThrow();
    emitter.emit("input", `${ESC}[31m`); // dropped before any listener
    expect(seen).toEqual(["a"]);
    expect(errors).toHaveLength(1);

    uninstall();
    expect(() => emitter.emit("input", "b")).toThrow(TypeError);
  });

  it("leaves non-input events untouched", () => {
    const emitter = new EventEmitter();
    const other = vi.fn();
    emitter.on("other", other);
    installTerminalInputGuard(emitter, guardAt({ t: 1 }).guard, () => undefined);
    emitter.emit("other", `${ESC}[31m`);
    expect(other).toHaveBeenCalledWith(`${ESC}[31m`);
  });
});

describe("X12 — the guard drops a late OSC 11 / DA1 answer before any handler (rule 5)", () => {
  it("swallows the answer's events and delivers the typing around them", () => {
    const clock = { t: 0 };
    const { guard } = guardAt(clock);
    clock.t = 700; // the answer of a slow link, after the launch query gave up waiting
    const delivered = ["h", `${ESC}]`, "11;rgb:ffff/ffff/ffff", `${ESC}\\`, `${ESC}[?62;22c`, "i"]
      .map((event) => guard.filter(event))
      .filter((kept): kept is string => kept !== undefined);
    expect(delivered).toEqual(["h", "i"]);
  });
  it("never drops pasted text, even text shaped like an answer", () => {
    const clock = { t: 0 };
    const { guard } = guardAt(clock);
    const delivered = [`${ESC}[200~`, "]11;rgb:ffff/ffff/ffff", `${ESC}[201~`]
      .map((event) => guard.filter(event))
      .filter((kept): kept is string => kept !== undefined);
    expect(delivered).toEqual([`${ESC}[200~`, "]11;rgb:ffff/ffff/ffff", `${ESC}[201~`]);
  });
  it("leaves Ctrl-C counting intact around a swallowed answer", () => {
    const clock = { t: 0 };
    const { guard, onExit } = guardAt(clock);
    expect(guard.filter("\u0003")).toBe("\u0003");
    expect(guard.filter(`${ESC}[?62;22c`)).toBeUndefined();
    clock.t = 100;
    expect(guard.filter("\u0003")).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
