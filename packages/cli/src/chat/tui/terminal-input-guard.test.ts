import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ESC_SPLIT_CHAR_DELAY_MS,
  asConsentKey,
  createTerminalInputGuard,
  crashesInkKeyParser,
  installTerminalInputGuard,
  decodeWin32InputRecord,
  isCtrlCEvent,
  isKittyKeyReleaseEvent,
  lastAnsweringKey,
  missedAnswerKey,
  nextPressCounts,
  metaPunctuationAsKitty,
  modifyOtherKeysAsKitty,
  answeredWithKey,
  normalizeKeypad,
  questionOnScreen,
  splitCoalescedEscape,
  wasPressedAgain,
} from "./terminal-input-guard.js";
import { keyRuns } from "./held-key.js";
import { COMPOSER_ALT_ENTER_MS, createPasteHold, PASTE_REST_MS } from "./terminal-input.js";

const ESC = "\u001b";

function guardAt(clock: { t: number }, onExit = vi.fn(), onArmed = vi.fn(), takesText = true) {
  return {
    guard: createTerminalInputGuard({ exitWindowMs: 1_500, onExit, onArmed, now: () => clock.t, takesText: () => takesText }),
    onExit,
    onArmed,
  };
}

describe("Shift+Up and Shift+Down", () => {
  it("go to a message of the person before anybody else sees the key, and stay a key where nobody takes them", () => {
    const went: string[] = [];
    let isHere = true;
    const guard = createTerminalInputGuard({ exitWindowMs: 1_500, onExit: vi.fn(), onArmed: vi.fn(), onOwnMessage: (direction) => { if (isHere) went.push(direction); return isHere; } });
    for (const key of [`${ESC}[1;2A`, `${ESC}[1;2B`, `${ESC}[1;2:1A`, `${ESC}[1;2:2A`]) expect(guard.filter(key)).toBeUndefined();
    expect(went).toEqual(["up", "down", "up", "up"]);
    for (const key of [`${ESC}[A`, `${ESC}[1;5A`, `${ESC}[1;2C`]) guard.filter(key);
    expect(went).toHaveLength(4);
    isHere = false;
    expect(guard.filter(`${ESC}[1;2A`)).toBeDefined();
  });
});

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

  it("gives an Esc to a voice that is heard, alone, and the next one to everything else", () => {
    const clock = { t: 1_000 };
    let isHeard = true;
    const onEsc = vi.fn(() => {
      const took = isHeard;
      isHeard = false;
      return took;
    });
    const guard = createTerminalInputGuard({
      exitWindowMs: 1_500, onExit: vi.fn(), onEsc, now: () => clock.t, metaChordIsLive: () => false,
    });
    for (const [esc, held] of [[ESC, undefined], [`${ESC}[27u`, undefined], [`${ESC}[27;1:1u`, `${ESC}[27;1:2u`]] as const) {
      isHeard = true;
      expect(guard.filter(esc)).toBeUndefined();
      if (held !== undefined) expect(guard.filter(held)).toBeUndefined();
      clock.t += 1_000;
      expect(guard.filter(esc)).toBe(esc);
    }
    isHeard = true;
    expect(guard.filter(`${ESC}a`)).toBe("a"); // Esc and a letter in one read: the letter stays
    expect(guard.filter(`${ESC}a`)).toEqual({ kind: "split-escape", char: "a" });
    isHeard = true;
    expect(guard.filter(ESC)).toBeUndefined();
    clock.t += COMPOSER_ALT_ENTER_MS - 1;
    expect(guard.filter("\r")).toBe(`${ESC}\r`); // Alt+Enter in two reads
    isHeard = true;
    expect(guard.filter(ESC)).toBeUndefined();
    clock.t += COMPOSER_ALT_ENTER_MS;
    expect(guard.filter("\r")).toBe("\r");
    onEsc.mockClear();
    for (const other of [`${ESC}[A`, `${ESC}[200~`, ESC, `${ESC}[201~`, `${ESC}b`]) guard.filter(other);
    expect(onEsc).toHaveBeenCalledTimes(1); // for the word chord, whose letter is no live chord here
  });

  it("gives a bracketed paste whole behind its end marker, without EVERY escape sequence in it", () => {
    const clock = { t: 1_000 };
    const { guard } = guardAt(clock);
    const events = [`${ESC}[200~`, "red ", `${ESC}[31m`, "text", `${ESC}[0m`, " done", `${ESC}[A`, `${ESC}[201~`];
    const kept = events.map((event) => guard.filter(event)).filter((event) => event !== undefined);
    expect(kept).toEqual([{ kind: "paste", text: "red text done" }]);
    // After the paste, keys are keys again.
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
  });

  it("a paste whose end marker never arrives stops swallowing keys after a long rest", () => {
    const clock = { t: 1_000 };
    const { guard } = guardAt(clock);
    guard.filter(`${ESC}[200~`);
    guard.filter("half a line");
    clock.t += PASTE_REST_MS;
    expect(guard.filter(`${ESC}[A`)).toBeUndefined(); // still inside the paste
    clock.t += 1;
    expect(guard.filter(`${ESC}[A`)).toEqual({ kind: "paste", text: "half a line", then: `${ESC}[A` });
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

  it("counts a first Ctrl-C that an earlier screen took, inside the same window only", () => {
    for (const [age, exits] of [[1_499, 1], [1_500, 0]] as const) {
      const onExit = vi.fn();
      const guard = createTerminalInputGuard({ exitWindowMs: 1_500, firstCtrlCAt: 1_000, onExit, now: () => 1_000 + age });
      guard.filter("\u0003");
      expect(onExit).toHaveBeenCalledTimes(exits);
    }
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

  it("an Esc that was read together with a turn of the wheel is one Esc, and the wheel turns once", () => {
    const report = `${ESC}[<64;5;7M`;
    for (const reads of [[`${ESC}${report}`], [report, `${ESC}${report.slice(0, 6)}`, report.slice(6)], [report, `${ESC}${ESC}[`, report.slice(2)]]) {
      const emitter = new EventEmitter();
      const keys: string[] = [];
      const turns: string[] = [];
      emitter.on("input", (value: string) => { keys.push(value); });
      const guard = createTerminalInputGuard({ exitWindowMs: 1_500, onExit: vi.fn(), onMouse: (event) => { turns.push(event); return true; } });
      installTerminalInputGuard(emitter, guard, () => {});
      for (const read of reads) emitter.emit("input", read);
      expect(keys).toEqual([ESC]);
      expect(turns).toEqual(reads.length === 1 ? [report] : [report, report]);
    }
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

  it("recognises the kitty-keyboard Ctrl-C report as Ctrl-C (incl. lock keys, excl. release and Ctrl+Shift+C)", () => {
    expect(isCtrlCEvent(`${ESC}[99;5u`)).toBe(true);
    expect(isCtrlCEvent(`${ESC}[99;5:1u`)).toBe(true);
    expect(isCtrlCEvent(`${ESC}[99;5:2u`)).toBe(true);
    expect(isCtrlCEvent(`${ESC}[99;69u`)).toBe(true);  // Ctrl + CapsLock
    expect(isCtrlCEvent(`${ESC}[99;133u`)).toBe(true); // Ctrl + NumLock
    expect(isCtrlCEvent(`${ESC}[99;5:3u`)).toBe(false); // key release
    expect(isCtrlCEvent(`${ESC}[99;6u`)).toBe(false);   // Ctrl+Shift+C
    expect(isCtrlCEvent("c")).toBe(false);
  });

  it("drops Kitty key-release events (:3) before handlers and before Ctrl-C counting", () => {
    const clock = { t: 1_000 };
    const { guard, onExit, onArmed } = guardAt(clock);
    for (const rel of [
      `${ESC}[13;2:3u`,
      `${ESC}[99;5:3u`,
      `${ESC}[1;1:3A`,
      `${ESC}[3;1:3~`,
      `${ESC}[57414;2:3u`,
    ]) {
      expect(isKittyKeyReleaseEvent(rel), JSON.stringify(rel)).toBe(true);
      expect(guard.filter(rel), JSON.stringify(rel)).toBeUndefined();
    }
    // Single Ctrl-C press + release arms ONCE and never triggers exit.
    expect(guard.filter(`${ESC}[99;5:1u`)).toBe(`${ESC}[99;5:1u`);
    clock.t += 50;
    expect(guard.filter(`${ESC}[99;5:3u`)).toBeUndefined();
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    // A second actual press inside the window exits.
    clock.t += 200;
    expect(guard.filter(`${ESC}[99;5:1u`)).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("decodes ConPTY Win32 input records without leaking protocol bytes", () => {
    const record = (vk: number, sc: number, unicode: number, down = 1, state = 0, repeat = 1) =>
      `${ESC}[${vk};${sc};${unicode};${down};${state};${repeat}_`;

    expect(decodeWin32InputRecord(record(65, 30, 97))).toBe("a");
    expect(decodeWin32InputRecord(record(65, 30, 65, 1, 16))).toBe("A");
    expect(decodeWin32InputRecord(record(13, 28, 13))).toBe("\r");
    expect(decodeWin32InputRecord(record(37, 75, 0))).toBe(`${ESC}[D`);
    expect(decodeWin32InputRecord(record(65, 30, 97, 0))).toBeUndefined();
    expect(decodeWin32InputRecord(record(17, 29, 0, 1, 8))).toBeUndefined();
    expect(decodeWin32InputRecord(record(65, 30, 0, 1, 10))).toBe(`${ESC}[65;7u`); // Ctrl+Alt+A
    expect(decodeWin32InputRecord(record(67, 46, 0, 1, 8))).toBe("\u0003"); // Ctrl+C
    expect(decodeWin32InputRecord(`${ESC}[65;30;97;1_`)).toBe("a");
    expect(decodeWin32InputRecord(`${ESC}[65;30;97;1`)).toBeUndefined();
  });

  it("reassembles a split ConPTY record before dispatching it", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[65;30;`)).toBeUndefined();
    expect(guard.filter("97;1_")).toBe("a");
    expect(guard.filter(`${ESC}[65;30;97;0;0;1_`)).toBeUndefined();
  });

  it("never decodes or buffers Win32-looking text inside a bracketed paste", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[65;30;97;1;0;1_`)).toBe("a"); // a real Win32 session
    for (const event of [`${ESC}[200~`, "[2024_Q3] report", "[13;28;13;1_", "[12"]) expect(guard.filter(event)).toBeUndefined();
    expect(guard.filter(`${ESC}[201~`)).toEqual({ kind: "paste", text: "[2024_Q3] report[13;28;13;1_[12" });
  });

  it("passes typed brackets through when they turn out not to be a Win32 record", () => {
    const plain = guardAt({ t: 1_000 }).guard;
    expect(plain.filter("[1")).toBe("[1");
    expect(plain.filter("]")).toBe("]");
    const win32 = guardAt({ t: 1_000 }).guard;
    expect(win32.filter(`${ESC}[65;30;97;1;0;1_`)).toBe("a");
    expect(win32.filter("[1")).toBeUndefined();
    expect(win32.filter("]")).toBe("[1]");
    expect(win32.filter(`${ESC}[65;30;`)).toBeUndefined();
    win32.filter(`${ESC}[200~`);
    expect(win32.paste.isOpen()).toBe(true); // a paste marker is never absorbed
  });

  it("does not enable win32 input mode, so ordinary CSI input remains unchanged", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[?9001h`)).toBeUndefined();
    expect(guard.filter(`${ESC}[A`)).toBe(`${ESC}[A`);
  });

  it("normalizes xterm modifyOtherKeys and Kitty keypad Enter to Kitty CSI-u so Ink parses all modified keys", () => {
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;13~`)).toBe(`${ESC}[13;2u`);
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;32~`)).toBe(`${ESC}[32;2u`);   // Shift+Space
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;127~`)).toBe(`${ESC}[127;2u`); // Shift+Backspace
    expect(modifyOtherKeysAsKitty(`${ESC}[27;2;9~`)).toBe(`${ESC}[9;2u`);     // Shift+Tab
    expect(modifyOtherKeysAsKitty(`${ESC}[27;5;99~`)).toBe(`${ESC}[99;5u`);   // Ctrl+C
    expect(normalizeKeypad(`${ESC}[57414u`)).toBe(`${ESC}[13u`);
    expect(normalizeKeypad(`${ESC}[57414;2u`)).toBe(`${ESC}[13;2u`);
    expect(normalizeKeypad(`${ESC}[57414;130u`)).toBe(`${ESC}[13;130u`);

    const clock = { t: 1_000 };
    const { guard, onExit } = guardAt(clock);
    expect(guard.filter(`${ESC}[27;2;13~`)).toBe(`${ESC}[13;2u`);
    expect(guard.filter(`${ESC}[27;2;32~`)).toBe(`${ESC}[32;2u`);
    expect(guard.filter(`${ESC}[57414;130u`)).toBe(`${ESC}[13;130u`);
    // Normalized modifyOtherKeys Ctrl-C participates in double-press exit too.
    expect(guard.filter(`${ESC}[27;5;99~`)).toBe(`${ESC}[99;5u`);
    clock.t += 200;
    expect(guard.filter(`${ESC}[27;5;99~`)).toBeUndefined();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});

describe("the number pad", () => {
  it("is the keys it shows, in the kitty codes that iTerm2 and Alacritty send", () => {
    for (let digit = 0; digit < 10; digit += 1) {
      expect(normalizeKeypad(`${ESC}[${57399 + digit}u`)).toBe(`${ESC}[${48 + digit}u`);
      expect(normalizeKeypad(`${ESC}[${57399 + digit};129u`)).toBe(`${ESC}[${48 + digit};129u`); // NumLock
    }
    const signs = { 57409: ".", 57410: "/", 57411: "*", 57412: "-", 57413: "+", 57415: "=", 57416: "," };
    for (const [code, sign] of Object.entries(signs)) {
      expect(normalizeKeypad(`${ESC}[${code}u`)).toBe(`${ESC}[${sign.charCodeAt(0)}u`);
    }
    const moves = { 57417: "[D", 57418: "[C", 57419: "[A", 57420: "[B", 57421: "[5~", 57422: "[6~", 57423: "[H", 57424: "[F", 57425: "[2~", 57426: "[3~" };
    for (const [code, move] of Object.entries(moves)) {
      expect(normalizeKeypad(`${ESC}[${code}u`)).toBe(`${ESC}${move}`);
      expect(normalizeKeypad(`${ESC}[${code};129u`)).toBe(`${ESC}${move}`);
    }
    expect(normalizeKeypad(`${ESC}[57420;2u`)).toBe(`${ESC}[1;2B`);
    expect(normalizeKeypad(`${ESC}[57421;5u`)).toBe(`${ESC}[5;5~`);
  });

  it("is the keys it shows in application mode, and leaves every other key alone", () => {
    expect([..."pqrstuvwxy"].map((letter) => normalizeKeypad(`${ESC}O${letter}`)).join("")).toBe("0123456789");
    expect([..."jklmnoMX"].map((letter) => normalizeKeypad(`${ESC}O${letter}`)).join("")).toBe("*+,-./\r=");
    for (const other of ["1", "\r", `${ESC}OA`, `${ESC}OP`, `${ESC}[49u`, `${ESC}[97;5u`, `${ESC}[A`, `${ESC}[57428u`]) {
      expect(normalizeKeypad(other)).toBeUndefined();
    }
    expect(normalizeKeypad(`${ESC}[49;;49u`)).toBe(`${ESC}[49;1u`);
  });

  it("drops a focus report", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}[I`)).toBeUndefined();
    expect(guard.filter(`${ESC}[O`)).toBeUndefined();
  });
});

describe("the key that answered a question", () => {
  const heard = (onEnterDropped?: () => void) => {
    const emitter = new EventEmitter();
    const got: string[] = [];
    emitter.on("input", (event: string) => got.push(event));
    const { guard } = guardAt({ t: 1_000 });
    const off = installTerminalInputGuard(emitter as unknown as Parameters<typeof installTerminalInputGuard>[0], guard, () => undefined, onEnterDropped);
    return { got, press: (event: string) => void emitter.emit("input", event), off };
  };

  it("held down or pressed again it is no text for the message line, and an Enter behind it sends nothing", () => {
    const { got, press, off } = heard();
    answeredWithKey("1");
    for (const event of ["1", "1", `${ESC}[49u`, "\r"]) press(event);
    expect(got).toEqual([]);
    press("h");
    press("1");
    press("\r");
    expect(got).toEqual(["h", "1", "\r"]);
    off();
  });

  /** Presses Enter so many ms after an answer, each by its own clock, and says how often it was sent and dropped. */
  const enters = (key: string, ...at: readonly number[]) => {
    vi.useFakeTimers();
    try {
      const dropped = vi.fn();
      const { got, press, off } = heard(dropped);
      answeredWithKey(key);
      let passed = 0;
      for (const moment of at) {
        vi.advanceTimersByTime(moment - passed);
        passed = moment;
        press("\r");
      }
      vi.advanceTimersByTime(2_000);
      off();
      return { sent: got.length, dropped: dropped.mock.calls.length };
    } finally {
      vi.useRealTimers();
    }
  };
  /** A key held down: the first repeat after `first`, the next ones every `every` ms, let go after three seconds. */
  const heldDown = (first: number, every: number): number[] =>
    Array.from({ length: Math.floor((3_000 - first) / every) }, (_, index) => first + index * every);

  it.each([
    ["1, and Enter a moment later", "1", [320], { sent: 1, dropped: 0 }],
    ["Enter, and Enter a moment later", "enter", [320], { sent: 1, dropped: 0 }],
    ["Enter, and Enter half a second later", "enter", [500], { sent: 1, dropped: 0 }],
    ["Enter, and Enter more than a second later", "enter", [1_100], { sent: 1, dropped: 0 }],
    ["Enter tapped twice", "enter", [180], { sent: 0, dropped: 1 }],
    ["Enter tapped twice, and once more", "enter", [180, 800], { sent: 1, dropped: 1 }],
    ["1 and two impatient Enters", "1", [100, 350], { sent: 1, dropped: 1 }],
    ["1, then Enter again and again, three times a second", "1", [250, 580, 910], { sent: 2, dropped: 1 }],
  ] as const)("answered with %s", (_what, key, at, expected) => {
    expect(enters(key, ...at)).toEqual(expected);
  });

  it.each([
    ["the fastest repeat of a Mac", 225, 30],
    ["the usual one of a Mac", 375, 90],
    ["a slower one of a Mac", 375, 180],
    ["a slow one of Windows", 500, 250],
    ["the slowest one of Windows", 500, 450],
    ["a slow start", 500, 90],
    ["the usual one of Linux", 660, 40],
    ["the usual one of Windows", 500, 33],
    ["the slowest start of Windows", 1_000 - 1, 33],
  ])("an Enter that is held down sends nothing: %s", (_what, first, every) => {
    expect(enters("enter", ...heldDown(first, every)).sent).toBe(0);
  });

  describe("a key that the screen did not use, and said so", () => {
    /** Presses `y` at these moments; says for each press that arrived whether it counts as pressed again. */
    const pressed = (at: readonly number[], during: (emitter: EventEmitter) => void = () => undefined): boolean[] => {
      vi.useFakeTimers();
      try {
        const emitter = new EventEmitter();
        const { guard } = guardAt({ t: 0 });
        const off = installTerminalInputGuard(emitter, guard, () => undefined);
        keyRuns(emitter); // as the App does when it starts
        const again: boolean[] = [];
        emitter.on("input", () => {
          again.push(wasPressedAgain());
          if (!wasPressedAgain()) nextPressCounts();
        });
        let passed = 0;
        for (const moment of at) {
          vi.advanceTimersByTime(moment - passed);
          passed = moment;
          emitter.emit("input", "y");
        }
        during(emitter);
        vi.advanceTimersByTime(2_000);
        off();
        return again;
      } finally {
        vi.useRealTimers();
      }
    };

    it.each([
      ["counts at once a second later", [0, 1_100], [false, true]],
      ["counts sooner too, when it does not come again", [0, 600], [false, true]],
      ["does not count as a second tap", [0, 150], [false, false]],
      ["counts after a second tap", [0, 150, 700], [false, false, true]],
      ["counts once", [0, 1_100, 2_200], [false, true, false]],
    ] as const)("%s", (_what, at, expected) => {
      expect(pressed(at)).toEqual(expected);
    });

    it.each([
      [225, 30],
      [375, 90],
      [375, 180],
      [500, 250],
      [500, 450],
      [660, 40],
    ])("is held down: the first repeat after %i ms, then every %i ms", (first, every) => {
      const held = [0, ...Array.from({ length: 12 }, (_, index) => first + index * every)];
      expect(pressed(held)).not.toContain(true);
      expect(pressed([...held, held.at(-1)! + 600]).filter(Boolean)).toHaveLength(1);
    });

    it("does not count when another key comes while it waits", () => {
      expect(pressed([0, 600], (emitter) => {
        vi.advanceTimersByTime(350);
        emitter.emit("input", ESC);
      })).toEqual([false, false, false]);
    });

    it("is forgotten with another key, and when a question comes up", () => {
      expect(pressed([0], (emitter) => {
        for (const key of ["n", "y"]) {
          vi.advanceTimersByTime(1_100);
          emitter.emit("input", key);
        }
      })).toEqual([false, false, false]);
      expect(pressed([0, 600], () => {
        questionOnScreen()();
        expect(missedAnswerKey()).toBe("y");
      })).toEqual([false]);
    });
  });

  it.each([
    ["enter", "go on\r"],
    ["1", "add to v1"],
  ])("a read that only ends in the key that answered is text: %s, %j", (key, read) => {
    vi.useFakeTimers();
    try {
      const { got, press, off } = heard();
      answeredWithKey(key);
      vi.advanceTimersByTime(500);
      press(read);
      vi.advanceTimersByTime(2_000);
      expect(got).toEqual([read]);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second tap that is read late, because the app was busy, sends nothing and is said", () => {
    vi.useFakeTimers();
    try {
      const dropped = vi.fn();
      const { got, press, off } = heard(dropped);
      answeredWithKey("1");
      vi.setSystemTime(Date.now() + 450); // no timer ran meanwhile
      press("\r");
      vi.advanceTimersByTime(2_000);
      expect(got).toEqual([]);
      expect(dropped).toHaveBeenCalledTimes(1);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an Enter that still waits when a question comes up is not used, and the question can say so", () => {
    vi.useFakeTimers();
    try {
      const { got, press, off } = heard();
      answeredWithKey("enter");
      vi.advanceTimersByTime(400);
      press("\r");
      vi.advanceTimersByTime(50);
      const gone = questionOnScreen();
      expect(missedAnswerKey()).toBe("Enter");
      vi.advanceTimersByTime(2_000);
      expect(got).toEqual([]);
      gone();
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an Enter as two signs, long after the answer, is one press", () => {
    vi.useFakeTimers();
    try {
      const { got, press, off } = heard();
      answeredWithKey("1");
      vi.advanceTimersByTime(5_000);
      press("\r\n");
      expect(got).toEqual(["\r\n"]);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an Enter that is held down while the app is busy sends nothing", () => {
    vi.useFakeTimers();
    try {
      const { got, press, off } = heard();
      answeredWithKey("enter");
      for (const [pause, keys] of [
        [500, "\r"],
        [40, "\r"],
        [900, "\r".repeat(22)],
        [40, "\r"],
        [700, "\r".repeat(17)],
      ] as const) {
        vi.advanceTimersByTime(pause);
        press(keys);
      }
      vi.advanceTimersByTime(2_000);
      expect(got).toEqual([]);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("text and its Enter in one read are a message, also right behind an answer", () => {
    const { got, press, off } = heard();
    answeredWithKey("1");
    press("go on\r");
    expect(got).toEqual(["go on\r"]);
    off();
  });

  it("keys behind an Enter that waits come after it", () => {
    vi.useFakeTimers();
    try {
      const { got, press, off } = heard();
      answeredWithKey("enter");
      vi.advanceTimersByTime(400);
      press("\r");
      press("h");
      expect(got).toEqual(["\r", "h"]);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is known for as long as the next question asks for, from its last press", () => {
    vi.useFakeTimers();
    try {
      const { press, off } = heard();
      answeredWithKey("1");
      vi.advanceTimersByTime(600);
      press("1"); // dropped: it still belongs to the answer
      vi.advanceTimersByTime(900);
      expect(lastAnsweringKey(900)).toBe("1");
      expect(lastAnsweringKey(899)).toBeUndefined();
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the next question can say that such a press was not used, once", () => {
    const { press, off } = heard();
    answeredWithKey("1");
    expect(missedAnswerKey()).toBeUndefined();
    press(`${ESC}[49u`);
    expect(missedAnswerKey()).toBe("1");
    expect(missedAnswerKey()).toBeUndefined();
    press("\r");
    expect(missedAnswerKey()).toBe("Enter");
    off();
  });

  it("a second Esc is never dropped: it stops the turn", () => {
    const { got, press, off } = heard();
    answeredWithKey(ESC);
    press(ESC);
    expect(got).toEqual([ESC]);
    off();
  });

  it("is given back when a text begins with it, and goes to the next question", () => {
    const { got, press, off } = heard();
    answeredWithKey("1");
    press("1");
    press(" more thing");
    expect(got).toEqual(["1", " more thing"]);
    answeredWithKey("1");
    const gone = questionOnScreen();
    press("1");
    expect(got.at(-1)).toBe("1");
    gone();
    off();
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

  it("gives each Ctrl-C of one read to the listeners alone, and the second one exits", () => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 });
    installTerminalInputGuard(emitter, guard, () => {});

    emitter.emit("input", "\u0003\u0003");
    expect(seen).toEqual(["\u0003"]);
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it.each([
    [true, ["abc", "\u0003", "y"]],
    [false, ["\u0003"]],
  ])("cuts a Ctrl-C out of the text read with it; the text goes only to a draft (draft: %s)", (takesText, delivered) => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 }, undefined, undefined, takesText);
    installTerminalInputGuard(emitter, guard, () => {});

    emitter.emit("input", "abc\u0003y");
    expect(seen).toEqual(delivered);
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    emitter.emit("input", "y"); // alone it is a key like any other
    expect(seen.at(-1)).toBe("y");
  });

  it.each([
    ["behind text", true, "abc\u0004", ["abc", "\u0004"]],
    ["behind text where a letter is an answer", false, "abc\u0004", ["abc\u0004"]],
    ["behind an Esc", true, `${ESC}\u0004`, [ESC, "\u0004"]],
    ["in a paste", true, `${ESC}[200~abc\u0004${ESC}[201~`, [`${ESC}[200~`, "abc\u0004", `${ESC}[201~`]],
  ])("gives a Ctrl-D of one read as a key of its own: %s", (_where, takesText, read, delivered) => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    installTerminalInputGuard(emitter, guardAt({ t: 1 }, undefined, undefined, takesText).guard, () => {});

    for (const event of read.match(/\u001b\[20[01]~|(?:(?!\u001b\[20[01]~)[^])+/gu) ?? []) emitter.emit("input", event);
    expect(seen).toEqual(delivered);
  });

  it.each(["\r", "\n", "\t", "\u007f", "\r\r"])("drops a control key read together with a Ctrl-C (%j)", (key) => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 });
    installTerminalInputGuard(emitter, guard, () => {});

    emitter.emit("input", `${key}\u0003${key}`);
    expect(seen).toEqual(["\u0003"]);
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).not.toHaveBeenCalled();
    emitter.emit("input", key); // alone it is a key like any other
    expect(seen).toEqual(["\u0003", key]);
  });

  it("counts nothing for Ctrl-C bytes inside a paste, however many", () => {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const { guard, onExit, onArmed } = guardAt({ t: 1 });
    installTerminalInputGuard(emitter, guard, () => {});

    const paste = [`${ESC}[200~`, "\u0003\u0003", "\u0003", "a\u0003\u0003", `${ESC}[201~`];
    for (const event of paste) emitter.emit("input", event);
    expect(seen).toEqual([`${ESC}[200~`, "\u0003\u0003\u0003a\u0003\u0003", `${ESC}[201~`]);
    expect(onArmed).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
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
      .filter((kept) => kept !== undefined);
    expect(delivered).toEqual([{ kind: "paste", text: "]11;rgb:ffff/ffff/ffff" }]);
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

describe("coalesced key bursts — one Ink event per key", () => {
  function wired(clock = { t: 1 }) {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const parts = guardAt(clock);
    installTerminalInputGuard(emitter, parts.guard, () => undefined);
    return { emitter, seen, ...parts };
  }

  // A read is split only around Ctrl-C and Ctrl-D (guard.separate); a control key read with a Ctrl-C is dropped (tests above).
  it("two Ctrl-C bytes in one read exit", () => {
    const { emitter, seen, onExit, onArmed } = wired();
    emitter.emit("input", "\u0003\u0003");
    expect(onArmed).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(["\u0003"]);
  });

  it("keeps line breaks and tabs inside the text run (an unbracketed paste stays one event)", () => {
    const { emitter, seen } = wired();
    emitter.emit("input", "line one\rline two\tend\n");
    expect(seen).toEqual(["line one\rline two\tend\n"]);
  });

  it("never splits inside a bracketed paste", () => {
    const { emitter, seen, onArmed } = wired();
    emitter.emit("input", `${ESC}[200~`);
    emitter.emit("input", "a\u0003b\u007f");
    emitter.emit("input", `${ESC}[201~`);
    expect(seen).toEqual([`${ESC}[200~`, "a\u0003b\u007f", `${ESC}[201~`]);
    expect(onArmed).not.toHaveBeenCalled();
  });

  it("still drops a late background answer whose BEL rode in the same event", () => {
    const { emitter, seen } = wired({ t: 0 });
    emitter.emit("input", "]11;rgb:ffff/ffff/ffff\u0007hi");
    expect(seen).toEqual(["hi"]);
  });
});

describe("legacy Shift+Enter (CSI 13;<mod>~)", () => {
  it("is rewritten to the kitty report Ink reads as Shift+Return", () => {
    const { guard } = guardAt({ t: 1 });
    expect(guard.filter(`${ESC}[13;2~`)).toBe(`${ESC}[13;2u`);
    expect(guard.filter(`${ESC}[13;3~`)).toBe(`${ESC}[13;3u`);
  });

  it("leaves F3 and non-newline modifiers alone", () => {
    const { guard } = guardAt({ t: 1 });
    expect(guard.filter(`${ESC}[13~`)).toBe(`${ESC}[13~`);
    expect(guard.filter(`${ESC}[13;5~`)).toBe(`${ESC}[13;5~`);
  });
});

describe("rule 6 — Esc read together with the next key", () => {
  const live = (chords: string) => (ch: string) => chords.includes(ch);
  const guardWith = (metaChordIsLive: (ch: string) => boolean, clock = { t: 1_000 }) =>
    createTerminalInputGuard({ exitWindowMs: 1_500, onExit: vi.fn(), metaChordIsLive, now: () => clock.t });

  it("picks out only the legacy ESC + printable ASCII form, never a control-string or CSI/SS3 opener", () => {
    expect(splitCoalescedEscape(`${ESC}f`)).toBe("f");
    expect(splitCoalescedEscape(`${ESC}F`)).toBe("F");
    expect(splitCoalescedEscape(`${ESC}7`)).toBe("7");
    expect(splitCoalescedEscape(`${ESC} `)).toBe(" ");
    expect(splitCoalescedEscape(`${ESC},`)).toBe(",");
    for (const opener of ["[", "O", "]", "\\", "P", "X", "^", "_"]) {
      expect(splitCoalescedEscape(`${ESC}${opener}`)).toBeUndefined();
    }
    for (const other of [`${ESC}\r`, `${ESC}\u007f`, `${ESC}\b`, `${ESC}${ESC}`, `${ESC}[27u`, `${ESC}[102;3u`, `${ESC}[A`, `${ESC}OA`, `${ESC}é`, "f", ESC, `${ESC}fo`]) {
      expect(splitCoalescedEscape(other)).toBeUndefined();
    }
  });

  it("splits an unlive chord into Esc then the key, and keeps a live chord as Alt+key", () => {
    const guard = guardWith(live("bf,."));
    expect(guard.filter(`${ESC}x`)).toEqual({ kind: "split-escape", char: "x" });
    expect(guard.filter(`${ESC}f`)).toBe(`${ESC}f`);
    expect(guard.filter(`${ESC}b`)).toBe(`${ESC}b`);
  });

  it("asks before the punctuation rewrite: a live ⌥. is still the kitty Alt+. report, an unlive ⌥, splits", () => {
    const guard = guardWith(live("."));
    expect(guard.filter(`${ESC}.`)).toBe(`${ESC}[46;3u`);
    expect(guard.filter(`${ESC},`)).toEqual({ kind: "split-escape", char: "," });
  });

  it("without metaChordIsLive every event passes exactly as before", () => {
    const { guard } = guardAt({ t: 1_000 });
    expect(guard.filter(`${ESC}f`)).toBe(`${ESC}f`);
    expect(guard.filter(`${ESC}x`)).toBe(`${ESC}x`);
    expect(guard.filter(`${ESC}.`)).toBe(`${ESC}[46;3u`);
  });

  it("never splits inside a bracketed paste, ESC+CR (⌥⏎), ESC+DEL, ESC+ESC, kitty reports, or a CSI opener", () => {
    const guard = guardWith(() => false);
    expect(guard.filter(`${ESC}\r`)).toBe(`${ESC}\r`);
    expect(guard.filter(`${ESC}\u007f`)).toBe(`${ESC}\u007f`);
    expect(guard.filter(`${ESC}${ESC}`)).toBe(`${ESC}${ESC}`);
    expect(guard.filter(`${ESC}[27u`)).toBe(`${ESC}[27u`);
    expect(guard.filter("f")).toBe("f");
    expect(guard.filter(`${ESC}[102;3u`)).toBe(`${ESC}[102;3u`);
    expect(guard.filter(`${ESC}[`)).toBe(`${ESC}[`);
    guard.filter(`${ESC}[200~`);
    expect(guard.filter(`${ESC}x`)).toBeUndefined(); // clipboard content: an escape is dropped, never split
    guard.filter("text");
    expect(guard.filter(`${ESC}[201~`)).toEqual({ kind: "paste", text: "text" });
  });

  it("the hold outlasts the App's Esc deferral", () => {
    expect(ESC_SPLIT_CHAR_DELAY_MS).toBeGreaterThan(COMPOSER_ALT_ENTER_MS);
  });

  describe("installTerminalInputGuard with a split", () => {
    const setup = (metaChordIsLive: (ch: string) => boolean) => {
      const emitter = new EventEmitter();
      const seen: string[] = [];
      emitter.on("input", (value: string) => { seen.push(value); });
      const uninstall = installTerminalInputGuard(emitter, guardWith(metaChordIsLive, { t: 1_000 }), () => undefined);
      return { emitter, seen, uninstall };
    };

    it("delivers Esc at once, then the key and everything after it in order once the hold ends", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(() => false);
        emitter.emit("input", "\r");
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", "ollow");
        emitter.emit("input", "\u0003");
        expect(seen).toEqual(["\r", ESC]);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS - 1);
        expect(seen).toEqual(["\r", ESC]);
        vi.advanceTimersByTime(1);
        expect(seen).toEqual(["\r", ESC, "f", "ollow", "\u0003"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a queued event that splits again holds the rest behind its own key", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(() => false);
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", `${ESC}x`);
        emitter.emit("input", "y");
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(seen).toEqual([ESC, "f", ESC]);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(seen).toEqual([ESC, "f", ESC, "x", "y"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a bracketed paste intact behind a held key", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(() => false);
        emitter.emit("input", `${ESC}q`);
        for (const event of [`${ESC}[200~`, "pasted", `${ESC}[31m`, `${ESC}x`, `${ESC}[201~`]) emitter.emit("input", event);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(seen).toEqual([ESC, "q", `${ESC}[200~`, "pasted", `${ESC}[201~`]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a live chord is delivered as one Alt+key event with no hold", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen } = setup(live("f"));
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", "x");
        expect(seen).toEqual([`${ESC}f`, "x"]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a consent surface reads ONLY the held key as Alt+key, so it can never decide a card", () => {
      vi.useFakeTimers();
      try {
        const emitter = new EventEmitter();
        const judged: Array<[string, boolean | undefined]> = [];
        emitter.on("input", (value: string) => { judged.push([value, asConsentKey({ meta: false }).meta]); });
        installTerminalInputGuard(emitter, guardWith(() => false, { t: 1_000 }), () => undefined);
        emitter.emit("input", `${ESC}1`);
        emitter.emit("input", "2");
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        emitter.emit("input", "3");
        expect(judged).toEqual([[ESC, false], ["1", true], ["2", false], ["3", false]]);
        expect(asConsentKey({ meta: false }).meta).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the held-key flag is cleared even when a listener throws", () => {
      vi.useFakeTimers();
      try {
        const emitter = new EventEmitter();
        const errors: unknown[] = [];
        emitter.on("input", (value: string) => { if (value === "1") throw new Error("boom"); });
        installTerminalInputGuard(emitter, guardWith(() => false, { t: 1_000 }), (error) => errors.push(error));
        emitter.emit("input", `${ESC}1`);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
        expect(errors).toHaveLength(1);
        expect(asConsentKey({ meta: false }).meta).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("uninstall clears the hold: no timer, no late key, and the queue is dropped", () => {
      vi.useFakeTimers();
      try {
        const { emitter, seen, uninstall } = setup(() => false);
        emitter.emit("input", `${ESC}f`);
        emitter.emit("input", "ollow");
        expect(vi.getTimerCount()).toBe(1);
        expect(() => uninstall()).not.toThrow();
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS * 2);
        expect(seen).toEqual([ESC]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("a paste on its way", () => {
  const START = `${ESC}[200~`;
  const END = `${ESC}[201~`;
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function screen(paste = createPasteHold(), isQuestion = () => false) {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    const slow: boolean[] = [];
    emitter.on("input", (value: string) => { seen.push(value); });
    const onExit = vi.fn();
    const install = (): (() => void) =>
      installTerminalInputGuard(
        emitter,
        createTerminalInputGuard({ exitWindowMs: 1_500, onExit, paste, takesText: () => !isQuestion() }),
        () => undefined,
        undefined,
        (isSlow) => { slow.push(isSlow); },
      );
    const uninstall = install();
    const type = (...events: string[]): void => { for (const event of events) emitter.emit("input", event); };
    return { emitter, seen, slow, onExit, install, uninstall, type };
  }

  it("is given whole behind its end, however long the pauses in it are, and no line end in it comes alone", () => {
    const { seen, type } = screen();
    type(START, "first line\r");
    vi.advanceTimersByTime(4_900);
    type("second line");
    vi.advanceTimersByTime(1_000);
    type("\r");
    vi.advanceTimersByTime(3_900);
    type("third line\r");
    expect(seen).toEqual([]);
    type(END);
    expect(seen).toEqual([START, "first line\rsecond line\rthird line\r", END]);
    type("\r");
    expect(seen.at(-1)).toBe("\r"); // behind it Enter is Enter
  });

  it("goes on when the screen changes in the middle of it", () => {
    const { seen, type, uninstall, install } = screen();
    type(START, "one\r");
    uninstall();
    install();
    type("two\r", END);
    expect(seen).toEqual([START, "one\rtwo\r", END]);
  });

  it.each(["1", "y", "\r"])("is no press of the key that has just answered a question: %j", (text) => {
    const { seen, type } = screen();
    type(text === "\r" ? "x" : text);
    answeredWithKey(text === "\r" ? "enter" : text);
    vi.advanceTimersByTime(20);
    type(START, text, END);
    expect(seen.slice(1)).toEqual([START, text === "\r" ? "\n" : text, END]);
  });

  it("is no key when it is only a line end or a control character", () => {
    for (const [text, given] of [["\r", ["\n"]], ["\r\n", ["\n"]], ["\r\r", ["\n\n"]], ["\u0003", []], ["\u007f", []]] as const) {
      const { seen, type } = screen();
      type(START, text, END);
      expect([text, seen]).toEqual([text, [START, ...given, END]]);
    }
  });

  it("answers no question with a line end that comes after it was given up", () => {
    let isQuestion = false;
    const { seen, type } = screen(createPasteHold(), () => isQuestion);
    for (const late of ["\r", "yes\r", "\n"]) {
      seen.length = 0;
      isQuestion = false;
      type(START, "text");
      vi.advanceTimersByTime(PASTE_REST_MS + 10);
      expect(seen).toEqual([START, "text", END]);
      isQuestion = true; // it came in the meantime
      vi.advanceTimersByTime(30_000);
      type(late, END);
      expect(seen.slice(3)).toEqual([START, late === "yes\r" ? late : "\n", END]);
      type("\r"); // behind the end mark Enter is Enter
      expect(seen.at(-1)).toBe("\r");
      vi.advanceTimersByTime(1_000);
    }
  });

  it("whose end mark is lost takes one Enter at a question, and the next one counts, as every key behind another one", () => {
    const { seen, type } = screen(createPasteHold(), () => true);
    const lose = (): void => {
      type(START, "text");
      vi.advanceTimersByTime(PASTE_REST_MS + 10);
      seen.length = 0;
    };
    lose();
    type("\r");
    vi.advanceTimersByTime(200);
    type("\r"); // still the paste
    expect(seen).toEqual([START, "\n", END, START, "\n", END]);
    vi.advanceTimersByTime(1_500);
    type("\r");
    expect(seen.slice(6)).toEqual(["\r"]);
    lose();
    for (let tap = 0; tap < 4; tap += 1) {
      type("\r"); // somebody who taps is heard after a second, however quickly the taps follow each other
      vi.advanceTimersByTime(350);
    }
    expect(seen.at(-1)).toBe("\r");
    lose();
    vi.advanceTimersByTime(1_500);
    type(`${ESC}[B`);
    vi.advanceTimersByTime(1_500);
    type("\r"); // an arrow was pressed, so the paste is over
    expect(seen).toEqual([`${ESC}[B`, "\r"]);
    lose();
    type(`${ESC}[I`, "\r"); // the window got the focus: nobody pressed a key
    expect(seen).toEqual([START, "\n", END]);
    lose();
    vi.advanceTimersByTime(60_000);
    type("\r");
    expect(seen).toEqual(["\r"]);
  });

  it.each([150, 400, 2_000])("whose end mark is lost is over for somebody who presses Enter every %i ms from the first second on", (pause) => {
    const { seen, type } = screen(createPasteHold(), () => true);
    type(START, "text");
    vi.advanceTimersByTime(1_000);
    let waited = 1_000;
    for (; waited < 20_000 && seen.at(-1) !== "\r"; waited += pause) {
      type("\r");
      if (seen.at(-1) !== "\r") vi.advanceTimersByTime(pause);
    }
    expect(seen.at(-1)).toBe("\r");
    expect(waited).toBeLessThanOrEqual(11_000);
  });

  it("goes on at a question while text comes between its line ends, however slowly", () => {
    const { seen, type } = screen(createPasteHold(), () => true);
    type(START);
    for (const piece of ["one", "\r", "1", "\r", "yes", "\r\n", "1\r"]) {
      type(piece);
      vi.advanceTimersByTime(2_400);
    }
    expect(seen).toEqual([]);
    type(END);
    expect(seen).toEqual([START, "one\r1\ryes\r\n1\r", END]);
  });

  it("is known when the terminal cuts its mark behind the bracket", () => {
    const { seen, type } = screen();
    type(`${ESC}[`);
    vi.advanceTimersByTime(1_000); // so long that it counts as Alt+[ already
    type("200~yes\r", END);
    expect(seen).toEqual([`${ESC}[`, START, "yes\r", END]);
  });

  it("without an end is given after a rest, and what still comes of it is text too", () => {
    const { seen, type } = screen();
    type(START, "a\rb");
    vi.advanceTimersByTime(PASTE_REST_MS - 1);
    vi.runAllTicks();
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(2);
    expect(seen).toEqual([START, "a\rb", END]);
    type("c\rd\r", "e\r");
    expect(seen.slice(3)).toEqual([START, "c\rd\r", END, START, "e\r", END]);
    type(END); // late: nothing is left to end
    expect(seen).toHaveLength(9);
    type("e\r");
    expect(seen.at(-1)).toBe("e\r"); // a line and Enter in one read, as always
  });

  it("Enter alone behind such a rest is Enter, and typing does not make the rest longer", () => {
    const { seen, type } = screen();
    type(START, "lost end");
    for (let i = 0; i < 24; i += 1) {
      vi.advanceTimersByTime(200);
      type("x");
    }
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(seen).toEqual([START, `lost end${"x".repeat(24)}`, END]);
    type("\r");
    expect(seen.at(-1)).toBe("\r");
  });

  it("ends with Esc or Ctrl-C pressed by hand, and with neither inside a burst", () => {
    for (const key of [ESC, "\u0003"]) {
      const { seen, type, onExit } = screen();
      type(START, "copied", key, " text");
      expect(seen).toEqual([]);
      vi.advanceTimersByTime(300);
      type(key);
      const text = key === ESC ? "copied text" : "copied\u0003 text";
      expect(seen).toEqual(key === ESC ? [START, text, END] : [START, text, END, key]);
      expect(onExit).not.toHaveBeenCalled();
    }
  });

  it("says that it is still coming in only when it takes a while, and then that it is there", () => {
    const { slow, type } = screen();
    type(START, "fast", END);
    vi.advanceTimersByTime(2_000);
    expect(slow).toEqual([]);
    type(START, "slow");
    vi.advanceTimersByTime(800);
    type(" and slower");
    vi.advanceTimersByTime(800);
    expect(slow).toEqual([true]);
    type(END);
    expect(slow).toEqual([true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a second paste behind one that lost its end is a paste of its own", () => {
    const { seen, type } = screen();
    type(START, "one");
    vi.advanceTimersByTime(1_000);
    type(START, "two", END);
    expect(seen).toEqual([START, "one", END, START, "two", END]);
  });

  it("a line end alone keeps a slow paste open", () => {
    const { seen, type } = screen();
    type(START);
    for (const piece of ["one", "\r", "two", "\r", "three"]) {
      type(piece);
      vi.advanceTimersByTime(2_500);
    }
    expect(seen).toEqual([]);
    type(END);
    expect(seen).toEqual([START, "one\rtwo\rthree", END]);
  });

  it.each([1, 2, 3, 4, 5].flatMap((at) => [["start", at] as const, ["end", at] as const]))(
    "knows a mark that is cut between two reads: the %s mark behind %i signs",
    (which, at) => {
      const { seen, type } = screen();
      // Behind the ESC of a start mark Ink waits for the rest by itself.
      const cutAt = (mark: string, behind: string): string[] =>
        at === 1 && which === "start" ? [mark, behind] : [mark.slice(0, at), mark.slice(at) + behind];
      const reads = [...(which === "start" ? cutAt(START, "one\rtwo") : [START, "one\rtwo"]), ...(which === "end" ? cutAt(END, "x") : [END, "x"])];
      for (const read of reads) {
        type(read);
        vi.advanceTimersByTime(10);
      }
      vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS * 3);
      expect(seen).toEqual([START, "one\rtwo", END, "x"]);
    },
  );

  it("Alt+[ is still that key, and an escape sequence in a paste that begins like the end mark is dropped", () => {
    const { seen, type } = screen();
    type(`${ESC}[`);
    vi.advanceTimersByTime(ESC_SPLIT_CHAR_DELAY_MS);
    type("a");
    expect(seen).toEqual([`${ESC}[`, "a"]);
    type(START, "red", `${ESC}[2`, "text", `${ESC}[20`, `${ESC}[31m`, " on", END);
    expect(seen.slice(2)).toEqual([START, "redtext on", END]);
  });
});
