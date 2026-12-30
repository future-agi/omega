import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  KEYBOARD_ENHANCE_DISABLE,
  KEYBOARD_ENHANCE_ENABLE,
  writeTtyControlSequence,
  consumeKeyboardEnhanceRestore,
  createPasteDecoder,
  createTerminalReplyFilter,
  disableKeyboardEnhance,
  enableKeyboardEnhance,
  isComposerNewlineSequence,
  isKeyboardEnhanceActive,
  isKittyKeyReleaseSequence,
  TERMINAL_REPLY_WINDOW_MS,
  writeBehindQueue,
  type TerminalInputEvent,
} from "./terminal-input.js";

/** Feed a whole sequence of Ink chunks and collect every event they decode to. */
function drive(chunks: readonly string[]): readonly TerminalInputEvent[] {
  const decoder = createPasteDecoder();
  const out: TerminalInputEvent[] = [];
  for (const chunk of chunks) {
    out.push(...decoder.push(chunk));
  }
  return out;
}

describe("bracketed paste spanning Ink events", () => {
  it("assembles the three-event form the terminal actually sends", () => {
    expect(drive(["[200~", "burst paste payload", "[201~"])).toEqual([
      { kind: "paste", text: "burst paste payload" }
    ]);
  });

  it("assembles the ESC-prefixed form too", () => {
    expect(drive(["\x1b[200~", "payload", "\x1b[201~"])).toEqual([
      { kind: "paste", text: "payload" }
    ]);
  });

  it("assembles a paste delivered as one chunk", () => {
    expect(drive(["[200~payload[201~"])).toEqual([{ kind: "paste", text: "payload" }]);
  });

  it("assembles a payload split across many chunks", () => {
    expect(drive(["[200~", "one ", "two ", "three", "[201~"])).toEqual([
      { kind: "paste", text: "one two three" }
    ]);
  });

  it("consumes the start marker without emitting anything", () => {
    const decoder = createPasteDecoder();
    expect(decoder.push("[200~")).toEqual([]);
    expect(decoder.isPasting()).toBe(true);
  });

  it("never emits a marker as text", () => {
    for (const event of drive(["[200~", "hello", "[201~"])) {
      expect(JSON.stringify(event)).not.toContain("200~");
      expect(JSON.stringify(event)).not.toContain("201~");
    }
  });

  it("normalizes CRLF and CR inside a paste to LF", () => {
    expect(drive(["[200~", "a\r\nb\rc", "[201~"])).toEqual([
      { kind: "paste", text: "a\nb\nc" }
    ]);
  });

  it("a paste NEVER submits, however many newlines it carries", () => {
    const events = drive(["[200~", "one\r\ntwo\r\nthree\r\n", "[201~"]);
    expect(events.some((e) => e.kind === "submit")).toBe(false);
    expect(events).toEqual([{ kind: "paste", text: "one\ntwo\nthree\n" }]);
  });

  it("keeps text that shares a chunk with the start marker — as TEXT, never as raw", () => {
    // `raw` means "the decoder consumed nothing from this chunk, replay the original". When the
    // chunk ALSO carried the marker and the payload, replaying it re-injects the marker as draft
    // text and duplicates the payload: this exact input produced the draft `before[200~insideinside`
    // (proven through a real Ink render, not just the decoder).
    expect(drive(["before[200~inside", "[201~"])).toEqual([
      { kind: "text", text: "before" },
      { kind: "paste", text: "inside" }
    ]);
  });

  it("emits `raw` only for a chunk it consumed NOTHING from", () => {
    // The invariant that makes `raw` safe for the caller to replay verbatim.
    const shapes = [
      "plain typing", "", "\x1b", "\x7f", "a",
      "[200~", "[201~", "before[200~inside", "[200~inside[201~after", "hello[201~world",
      "ship it\r", "line one\nline two", "\r"
    ];
    for (const shape of shapes) {
      const events = createPasteDecoder().push(shape);
      if (events.some((e) => e.kind === "raw")) {
        expect(events, `raw must be the only event for ${JSON.stringify(shape)}`).toHaveLength(1);
      }
    }
  });

  it("keeps typing on BOTH sides of a stray closing marker", () => {
    expect(drive(["hello[201~world"])).toEqual([
      { kind: "text", text: "hello" },
      { kind: "text", text: "world" }
    ]);
  });

  it("keeps a trailing CR inside the brackets as content, and never submits it", () => {
    // Copying a whole line usually carries its newline. Inside a paste that is CONTENT — submitting
    // there would send half of a two-line paste as a message.
    const events = drive(["[200~", "trailing cr paste\r", "[201~"]);
    expect(events).toEqual([{ kind: "paste", text: "trailing cr paste\n" }]);
    expect(events.some((e) => e.kind === "submit")).toBe(false);
  });

  it("submits when the user's Enter shares the chunk with the closing marker", () => {
    expect(drive(["[200~pasted prompt[201~\r"])).toEqual([
      { kind: "paste", text: "pasted prompt" },
      { kind: "submit" }
    ]);
  });

  it("emits trailing text after the end marker as text, not as a lost chunk", () => {
    expect(drive(["[200~", "inside[201~after"])).toEqual([
      { kind: "paste", text: "inside" },
      { kind: "text", text: "after" }
    ]);
  });

  it("handles two pastes in a row", () => {
    expect(drive(["[200~", "one", "[201~", "[200~", "two", "[201~"])).toEqual([
      { kind: "paste", text: "one" },
      { kind: "paste", text: "two" }
    ]);
  });

  it("swallows a named-key chunk that lands mid-paste rather than acting on it", () => {
    const decoder = createPasteDecoder();
    decoder.push("[200~");
    expect(decoder.push("")).toEqual([]);
    expect(decoder.push("text[201~")).toEqual([{ kind: "paste", text: "text" }]);
  });
});

describe("flush — an unterminated paste can never swallow input forever", () => {
  it("emits the buffered payload when the end marker never arrives", () => {
    const decoder = createPasteDecoder();
    decoder.push("[200~");
    decoder.push("orphaned payload");
    expect(decoder.isPasting()).toBe(true);
    expect(decoder.flush()).toEqual([{ kind: "paste", text: "orphaned payload" }]);
    expect(decoder.isPasting()).toBe(false);
  });

  it("flush is a no-op when no paste is open", () => {
    expect(createPasteDecoder().flush()).toEqual([]);
  });

  it("returns to normal decoding after a flush", () => {
    const decoder = createPasteDecoder();
    decoder.push("[200~");
    decoder.flush();
    expect(decoder.push("hello")).toEqual([{ kind: "raw" }]);
  });
});

describe("submit disambiguation — Enter behaves the same typed or coalesced", () => {
  it("text glued to a carriage return is text THEN submit", () => {
    expect(drive(["ship it\r"])).toEqual([
      { kind: "text", text: "ship it" },
      { kind: "submit" }
    ]);
  });

  it("text glued to a newline is text THEN submit (the composer reads it as ⌃J into a draft being written)", () => {
    expect(drive(["ship it\n"])).toEqual([
      { kind: "text", text: "ship it" },
      { kind: "submit" }
    ]);
  });

  it("text glued to CRLF is still text THEN submit", () => {
    expect(drive(["ship it\r\n"])).toEqual([
      { kind: "text", text: "ship it" },
      { kind: "submit" }
    ]);
  });

  it("a burst of ⌃J presses is that many newlines, not a paste", () => {
    expect(drive(["\n".repeat(9)])).toEqual(Array.from({ length: 9 }, () => ({ kind: "newline" })));
    expect(drive(["going\n\n"])).toEqual([
      { kind: "text", text: "going" },
      { kind: "newline" },
      { kind: "newline" }
    ]);
  });

  it("a bare carriage return is a submit", () => {
    expect(drive(["\r"])).toEqual([{ kind: "submit" }]);
  });

  it("Ink's blanked named-key chunk falls through to the reducer", () => {
    expect(drive([""])).toEqual([{ kind: "raw" }]);
  });

  it("ordinary typing falls through to the reducer untouched", () => {
    expect(drive(["a"])).toEqual([{ kind: "raw" }]);
    expect(drive(["hello"])).toEqual([{ kind: "raw" }]);
  });

  it("an unbracketed MULTI-line chunk is a paste, not a submit", () => {
    expect(drive(["line one\nline two"])).toEqual([
      { kind: "paste", text: "line one\nline two", unmarked: true }
    ]);
  });

  it("several lines without a mark are never sent, also when this terminal has marked a paste before", () => {
    const marked = "\x1b[200~a\rb\x1b[201~";
    const paste = { kind: "paste", text: "a\nb" };
    // `paste-buffer` of tmux marks nothing, and Cmd+V in the same tmux does.
    expect(drive([marked, "one\rtwo\rthree"])).toEqual([paste, { kind: "paste", text: "one\ntwo\nthree", unmarked: true }]);
    // Lines beside a mark belong to that paste.
    expect(drive([marked, "say hello\rbye\x1b[201~"])).toEqual([paste, { kind: "paste", text: "say hello\nbye" }]);
  });

  it("an unbracketed multi-line chunk ending in a break is still a paste", () => {
    const events = drive(["line one\nline two\n"]);
    expect(events.some((e) => e.kind === "submit")).toBe(false);
    expect(events).toEqual([{ kind: "paste", text: "line one\nline two\n", unmarked: true }]);
  });

  it("control chords are never reinterpreted", () => {
    expect(drive(["\x1b"])).toEqual([{ kind: "raw" }]);
    expect(drive(["\x7f"])).toEqual([{ kind: "raw" }]);
  });
});

describe("composer newline sequences — Shift+Enter / Alt+Enter must never submit or type CSI", () => {
  it("xterm modifyOtherKeys Shift+Enter is a newline, with or without the ESC Ink strips", () => {
    expect(drive(["\x1b[27;2;13~"])).toEqual([{ kind: "newline" }]);
    expect(drive(["[27;2;13~"])).toEqual([{ kind: "newline" }]);
  });

  it("kitty CSI u Shift+Enter is a newline", () => {
    expect(drive(["\x1b[13;2u"])).toEqual([{ kind: "newline" }]);
    expect(drive(["[13;2u"])).toEqual([{ kind: "newline" }]);
  });

  it("kitty CSI u event types: press (:1) and repeat (:2) insert a newline; release (:3) is ignored", () => {
    expect(drive(["\x1b[13;2:1u"])).toEqual([{ kind: "newline" }]);
    expect(drive(["[13;2:1u"])).toEqual([{ kind: "newline" }]);
    expect(drive(["\x1b[13;2:2u"])).toEqual([{ kind: "newline" }]);
    expect(drive(["[13;2:2u"])).toEqual([{ kind: "newline" }]);
    // Key release must NEVER double-insert a newline and must NEVER leak raw CSI text.
    expect(isComposerNewlineSequence("\x1b[13;2:3u")).toBe(false);
    expect(isKittyKeyReleaseSequence("\x1b[13;2:3u")).toBe(true);
    expect(isKittyKeyReleaseSequence("[13;2:3u")).toBe(true);
    expect(drive(["\x1b[13;2:3u"])).toEqual([]);
    expect(drive(["[13;2:3u"])).toEqual([]);
  });

  it("decodes modifier bitmasks with CapsLock (+64) and NumLock (+128) for Kitty and modifyOtherKeys", () => {
    // Shift (1) + CapsLock (64) = 65 -> param 66; Shift + NumLock (128) -> param 130; both -> 194.
    for (const seq of [
      "\x1b[13;66u",
      "[13;66u",
      "\x1b[13;130u",
      "\x1b[13;194u",
      "\x1b[13;67u",  // Alt + CapsLock
      "\x1b[13;68u",  // Shift + Alt + CapsLock
      "\x1b[13;66:1u",
      "\x1b[13;2:1;13u", // associated text field
      "\x1b[13:13;2u",   // alternate key field
      "\x1b[27;66;13~",
      "[27;130;13~",
      "\x1b[57414;2u",   // Kitty keypad Enter + Shift
      "\x1b[57414;130u", // Kitty keypad Enter + Shift + NumLock
    ]) {
      expect(isComposerNewlineSequence(seq), JSON.stringify(seq)).toBe(true);
      expect(drive([seq]), JSON.stringify(seq)).toEqual([{ kind: "newline" }]);
    }
    // Plain Enter with only lock keys or Ctrl+Enter must NOT match newline.
    for (const nonNewline of [
      "\x1b[13;1u",
      "\x1b[13;65u",  // CapsLock only
      "\x1b[13;129u", // NumLock only
      "\x1b[13;5u",   // Ctrl+Enter
      "\x1b[13;6u",   // Ctrl+Shift+Enter
      "\x1b[57414;2:3u", // keypad Enter release
    ]) {
      expect(isComposerNewlineSequence(nonNewline), JSON.stringify(nonNewline)).toBe(false);
    }
    expect(drive(["\x1b[57414;2:3u"])).toEqual([]);
  });

  it("exports paired keyboard enhancement enable/disable sequences and balances push/pop state 1:1", () => {
    expect(KEYBOARD_ENHANCE_ENABLE).toBe("\x1b[>4;1m\x1b[>1u");
    expect(KEYBOARD_ENHANCE_DISABLE).toBe("\x1b[<u\x1b[>4;0m");
    const writes: string[] = [];
    const out = { write: (s: string) => { writes.push(s); } };
    // Ensure clean baseline even if an earlier test pushed.
    disableKeyboardEnhance(out);
    writes.length = 0;

    expect(isKeyboardEnhanceActive()).toBe(false);
    expect(disableKeyboardEnhance(out)).toBe(false);
    expect(consumeKeyboardEnhanceRestore()).toBe(false);
    expect(writes).toEqual([]);

    expect(enableKeyboardEnhance(out)).toBe(true);
    expect(enableKeyboardEnhance(out)).toBe(false); // no double push
    expect(isKeyboardEnhanceActive()).toBe(true);
    expect(writes).toEqual([KEYBOARD_ENHANCE_ENABLE]);

    expect(disableKeyboardEnhance(out)).toBe(true);
    expect(disableKeyboardEnhance(out)).toBe(false); // no double pop
    expect(consumeKeyboardEnhanceRestore()).toBe(false);
    expect(isKeyboardEnhanceActive()).toBe(false);
    expect(writes).toEqual([KEYBOARD_ENHANCE_ENABLE, KEYBOARD_ENHANCE_DISABLE]);

    // Lifecycle restore claims an unpopped push once.
    expect(enableKeyboardEnhance(out)).toBe(true);
    expect(consumeKeyboardEnhanceRestore()).toBe(true);
    expect(consumeKeyboardEnhanceRestore()).toBe(false);
    expect(disableKeyboardEnhance(out)).toBe(false);
  });

  it("ESC CR (Option/Alt+Enter) is a newline, not a submit", () => {
    expect(drive(["\x1b\r"])).toEqual([{ kind: "newline" }]);
    expect(drive(["\x1b\n"])).toEqual([{ kind: "newline" }]);
  });

  it("plain Enter still submits", () => {
    expect(drive(["\r"])).toEqual([{ kind: "submit" }]);
  });
});

describe("terminal control writes", () => {
  it("flushes masked output before writing a control sequence", () => {
    let flushes = 0;
    const writes: string[] = [];
    writeTtyControlSequence({
      flushPendingOutput: () => { flushes += 1; },
      write: (value) => { writes.push(value); },
    }, "\x1b[?2004h");
    expect(flushes).toBe(1);
    expect(writes).toEqual(["\x1b[?2004h"]);
  });
});

describe("stray end markers — a marker is never content", () => {
  it("swallows a closing marker that arrives after a premature flush", () => {
    // Measured live: the terminal split the three paste events ~400 ms apart, the flush timer closed
    // the paste, and the real `ESC[201~` then landed as literal text — `paced paste payload[201~`.
    const decoder = createPasteDecoder();
    decoder.push("[200~");
    decoder.push("paced paste payload");
    expect(decoder.flush()).toEqual([{ kind: "paste", text: "paced paste payload" }]);
    expect(decoder.push("[201~")).toEqual([]);
  });

  it("swallows a bare closing marker with no paste ever opened", () => {
    expect(drive(["[201~"])).toEqual([]);
    expect(drive(["\x1b[201~"])).toEqual([]);
  });

  it("keeps real text that shares a chunk with a stray closing marker", () => {
    expect(drive(["[201~after"])).toEqual([{ kind: "text", text: "after" }]);
  });
});

describe("X12 — a late answer to the background query never reaches a key handler (ROB-07)", () => {
  const ESC = "\u001b";
  /** Run Ink's events (ESC attached, as its stdin emitter broadcasts them) through one filter. */
  function deliver(events: readonly string[], options: { now?: () => number; windowMs?: number } = {}): string[] {
    const filter = createTerminalReplyFilter(options);
    return events.map((event) => filter.filter(event)).filter((kept): kept is string => kept !== undefined);
  }

  it("drops an ST-terminated OSC 11 answer, split the way Ink's parser splits it", () => {
    // Ink 6.8 emits `ESC ]` as its own event, the payload as text, and `ESC \\` as its own event.
    expect(deliver([`${ESC}]`, "11;rgb:ffff/ffff/ffff", `${ESC}\\`, "h", "i"])).toEqual(["h", "i"]);
  });
  it("drops a BEL-terminated answer and keeps typing that rode in the same event", () => {
    expect(deliver([`${ESC}]`, "11;rgb:0000/0000/0000\u0007hello"])).toEqual(["hello"]);
    expect(deliver([`${ESC}]`, "11;rgb:0000/0000/0000\u0007"])).toEqual([]);
  });
  it("drops a payload that arrives in several events", () => {
    expect(deliver([`${ESC}]`, "11;rgb:ff", "ff/ffff/ffff", `${ESC}\\`, "x"])).toEqual(["x"]);
  });
  it("drops a DA1 answer at any time, window or not", () => {
    let t = 0;
    const filter = createTerminalReplyFilter({ now: () => t });
    t = TERMINAL_REPLY_WINDOW_MS * 10;
    expect(filter.filter(`${ESC}[?62;22c`)).toBeUndefined();
    expect(filter.filter(`${ESC}[?1;2c`)).toBeUndefined();
    expect(filter.filter(`${ESC}[A`)).toBe(`${ESC}[A`); // an arrow key is a key
  });
  it("after the window AND a keystroke an `ESC ]` is delivered as before (Alt+] stays a key)", () => {
    let t = 0;
    const filter = createTerminalReplyFilter({ now: () => t });
    expect(filter.filter("a")).toBe("a");
    t = TERMINAL_REPLY_WINDOW_MS;
    expect(filter.filter(`${ESC}]`)).toBe(`${ESC}]`);
    expect(filter.filter("11;rgb:ffff/ffff/ffff")).toBe("11;rgb:ffff/ffff/ffff");
  });
  it("an answer read after the window but before any keystroke is still dropped (a loaded machine reads late)", () => {
    let t = 0;
    const filter = createTerminalReplyFilter({ now: () => t });
    t = TERMINAL_REPLY_WINDOW_MS * 4; // the process got no CPU for 12 s; the bytes were waiting in order
    expect([`${ESC}]`, "11;rgb:ffff/ffff/ffff", `${ESC}\\`, "h"].map((e) => filter.filter(e))).toEqual([undefined, undefined, undefined, "h"]);
    expect(filter.filter(`${ESC}]`)).toBe(`${ESC}]`); // typed and past the window: disarmed
  });
  it("survives a reply split across reads: ESC alone, then `]11;…`; a terminator split into ESC and `\\`", () => {
    // Ink flushes a lone trailing ESC as its own event when the rest of the bytes come in a later read.
    expect(deliver(["]11;rgb:ffff/ffff/ffff", `${ESC}\\`, "x"])).toEqual(["x"]);
    expect(deliver([`${ESC}]`, "11;rgb:ffff/ffff/ffff", ESC, "\\", "y"])).toEqual(["y"]);
    expect(deliver([`${ESC}]`, "11;rgb:ffff/ffff/ffff", ESC, "\\z"])).toEqual(["z"]);
    expect(deliver(["[?62;22c", "w"])).toEqual(["w"]); // a DA1 answer whose ESC came alone
  });
  it("once disarmed, text shaped like a split answer is ordinary typing", () => {
    let t = 0;
    const filter = createTerminalReplyFilter({ now: () => t });
    expect(filter.filter("a")).toBe("a");
    t = TERMINAL_REPLY_WINDOW_MS;
    expect(filter.filter("]11;x")).toBe("]11;x");
    expect(filter.filter("[?1;2c")).toBe("[?1;2c");
  });
  it("`ESC ]` followed by ordinary typing ends the reply at once and delivers the typing", () => {
    expect(deliver([`${ESC}]`, "a", "b"])).toEqual(["a", "b"]);
    expect(deliver([`${ESC}]`, `${ESC}[A`, "c"])).toEqual([`${ESC}[A`, "c"]);
  });
  it("an escape sequence inside an unterminated payload ends it and is delivered", () => {
    expect(deliver([`${ESC}]`, "11;rgb:ffff", `${ESC}[200~`, "pasted", `${ESC}[201~`])).toEqual([`${ESC}[200~`, "pasted", `${ESC}[201~`]);
  });
  it("a payload with no terminator never swallows Enter, ends at an 8-bit ST, and stops at a colour report's length", () => {
    const cut = "11;rgb:ffff/ffff/ffff"; // 21 characters; the longest colour report (`rgba:` with 4 x 4 digits) is 27
    // A reply cut before its terminator: a line break is never part of a reply, so Enter is a key again.
    expect(deliver([`${ESC}]`, cut, "h", "i", "\r", "j"])).toEqual(["\r", "j"]);
    expect(deliver([`${ESC}]`, `${cut}\rnext`])).toEqual(["\rnext"]);
    expect(deliver([`]${cut}`, "\n"])).toEqual(["\n"]);
    // C1 String Terminator (U+009C, how a UTF-8 terminal sends the 8-bit ST) ends the reply like BEL.
    expect(deliver([`${ESC}]`, `${cut}\u009c`, "h"])).toEqual(["h"]);
    expect(deliver([`${ESC}]`, `${cut}\u009chello`])).toEqual(["hello"]);
    // Past 64 characters it is not a colour report: of 80 typed keys after the cut payload, the
    // first 43 (21 + 43 = 64) are lost, every later one is delivered.
    const typed = Array.from({ length: 80 }, () => "a");
    expect(deliver([`${ESC}]`, cut, ...typed])).toEqual(typed.slice(64 - cut.length));
    // An unbracketed paste that only starts like a reply is longer than any colour report: delivered whole.
    const paste = `]1;${"x".repeat(100)}`;
    expect(deliver([paste, "y"])).toEqual([paste, "y"]);
  });
  it("the 64-character bound holds when the event also carries a line break, BEL or 8-bit ST past it", () => {
    const long = `]1;${"x".repeat(100)}`; // an unbracketed paste that only starts like a reply
    expect(deliver([`${long}\nmore`])).toEqual([`${long}\nmore`]);
    expect(deliver([`${long}\u0007tail`])).toEqual([`${long}\u0007tail`]);
    expect(deliver([`${long}\u009ctail`])).toEqual([`${long}\u009ctail`]);
    // A reply cut before its terminator, then one unbracketed multi-line paste: delivered whole.
    const pasted = `${"y".repeat(200)}\nrest`;
    expect(deliver([`${ESC}]`, "11;rgb:ffff", pasted])).toEqual([pasted]);
    // At the bound exactly: 21 + 43 = 64 characters is still a reply, which the line break or BEL ends.
    const cut = "11;rgb:ffff/ffff/ffff";
    expect(deliver([`${ESC}]`, cut, `${"a".repeat(43)}\rj`])).toEqual(["\rj"]);
    expect(deliver([`${ESC}]`, cut, `${"a".repeat(43)}\u0007k`])).toEqual(["k"]);
    expect(deliver([`${ESC}]`, cut, `${"a".repeat(44)}\rj`])).toEqual([`${"a".repeat(44)}\rj`]);
  });
  it("the window is TERMINAL_REPLY_WINDOW_MS (3 s) from creation", () => {
    expect(TERMINAL_REPLY_WINDOW_MS).toBe(3_000);
    let t = 1_000;
    const filter = createTerminalReplyFilter({ now: () => t });
    t = 1_000 + TERMINAL_REPLY_WINDOW_MS - 1;
    expect(filter.filter(`${ESC}]`)).toBeUndefined();
  });
});

describe("a sequence for the terminal while a picture is still on its way", () => {
  it("goes behind the picture, past the wrapper, and only while something is held back", async () => {
    const written: string[] = [];
    const go: (() => void)[] = [];
    const slow = new Writable({
      decodeStrings: false,
      write: (chunk: string, _encoding, done) => {
        go.push(() => { written.push(chunk); done(); });
      },
    });
    const atExit = vi.fn();
    const before = process.listenerCount("exit");
    expect(writeBehindQueue(slow, "[mouse on]", atExit)).toBe(false);
    slow.write("[picture]");
    const wrapped = vi.fn();
    slow.write = wrapped as never; // the look for keys
    expect(writeBehindQueue(slow, "[mouse on]", atExit)).toBe(true);
    expect(process.listenerCount("exit")).toBe(before + 1); // a program that ends now still writes it
    go.shift()!();
    await vi.waitFor(() => expect(go).toHaveLength(1));
    go.shift()!();
    await vi.waitFor(() => expect(process.listenerCount("exit")).toBe(before));
    expect(written).toEqual(["[picture]", "[mouse on]"]);
    expect(wrapped).not.toHaveBeenCalled();
    expect(atExit).not.toHaveBeenCalled();
  });

  it("goes out directly while the program is ending: what waits then never reaches the terminal", () => {
    const stuck = new Writable({ write: () => {} });
    stuck.write("[picture]");
    const ending = process as { _exiting?: boolean };
    const before = process.listenerCount("exit");
    ending._exiting = true;
    try {
      expect(writeBehindQueue(stuck, "[mouse off]", () => {})).toBe(false);
    } finally {
      ending._exiting = false;
    }
    expect(process.listenerCount("exit")).toBe(before);
  });
});
