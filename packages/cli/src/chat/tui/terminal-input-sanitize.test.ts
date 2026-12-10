import { describe, expect, it } from "vitest";
import {
  carriesPasteMarker,
  createPasteDecoder,
  sanitizePastedText,
  sanitizeStrayPromptText,
  type TerminalInputEvent
} from "./terminal-input.js";

/**
 * W5-01 — what a PASTE is allowed to put in the draft.
 *
 * A paste is inserted verbatim, and a clipboard very often holds TERMINAL OUTPUT: a `git diff`, a
 * failing test log, a stack trace. Those carry ANSI escape sequences, and verbatim insertion hands
 * them straight back to the terminal on the next repaint — the composer paints colours and moves the
 * cursor on the user's behalf, the wrap arithmetic counts cells nobody can see, and the message that
 * reaches the model is littered with `ESC[31m`. Control bytes are the same defect in miniature: a
 * pasted BEL beeps once per repaint.
 *
 * The rule is: a paste keeps its TEXT — including the newlines and tabs that make it a paste — and
 * loses everything the terminal wrapped it in. Ordinary typing and key chords never pass through here
 * (they are emitted as `raw`), which is the property the last block guards.
 */

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const paste = (events: readonly TerminalInputEvent[]): string | undefined =>
  events.find((e): e is { kind: "paste"; text: string } => e.kind === "paste")?.text;

describe("sanitizePastedText", () => {
  it("strips SGR colour sequences and keeps the words", () => {
    expect(sanitizePastedText(`${ESC}[31mERROR${ESC}[0m build failed`)).toBe("ERROR build failed");
  });

  it("keeps the newlines and tabs that make a paste a paste", () => {
    expect(sanitizePastedText("one\ttab\nsecond line\n")).toBe("one\ttab\nsecond line\n");
  });

  it("drops control bytes that are not text (BEL, NUL, DEL, C1)", () => {
    const junk = `a${BEL}b${String.fromCharCode(0)}c${String.fromCharCode(127)}d${String.fromCharCode(155)}e`;
    expect(sanitizePastedText(junk)).toBe("abcde");
  });

  it("removes a whole OSC string, terminator and all", () => {
    expect(sanitizePastedText(`${ESC}]0;window title${BEL}keep this`)).toBe("keep this");
  });

  it("reduces an OSC-8 hyperlink to its visible label", () => {
    const link = `see ${ESC}]8;;https://example.test${ESC}\\the report${ESC}]8;;${ESC}\\ now`;
    expect(sanitizePastedText(link)).toBe("see the report now");
  });

  it("removes cursor-movement and screen-clearing sequences (a paste must never drive the terminal)", () => {
    expect(sanitizePastedText(`${ESC}[2J${ESC}[H${ESC}[?1049hgotcha`)).toBe("gotcha");
  });

  it("removes an unterminated escape at the end of the payload", () => {
    expect(sanitizePastedText(`tail${ESC}[`)).toBe("tail");
  });

  it("leaves ordinary text — including unicode and emoji — exactly as it is", () => {
    expect(sanitizePastedText("résumé 你好 👍🏽 ok")).toBe("résumé 你好 👍🏽 ok");
  });
});

describe("sanitizeStrayPromptText (what a security prompt hands back to the composer)", () => {
  it("strips the bracketed-paste markers Ink delivers with the ESC already removed", () => {
    expect(sanitizeStrayPromptText("[200~pasted sentence[201~")).toBe("pasted sentence");
  });

  it("returns undefined when a chunk is nothing but markers — that is not the user typing", () => {
    expect(sanitizeStrayPromptText("[200~")).toBeUndefined();
    expect(sanitizeStrayPromptText("[201~")).toBeUndefined();
    expect(sanitizeStrayPromptText(`${ESC}[31m${ESC}[0m`)).toBeUndefined();
  });

  it("keeps an ordinary sentence untouched", () => {
    expect(sanitizeStrayPromptText("stop, run the tests first")).toBe("stop, run the tests first");
  });
});

// F24 review — a paste is not a keystroke. A security prompt has no paste decoder, and Ink hands it a
// paste as three events: the start marker (ESC stripped), the payload, the end marker. The marker-only
// chunk sanitizes to nothing, so the prompt needs a way to tell "a paste began" from "nothing arrived",
// or a pasted lone `1` reaches an armed approval card as if it were a keypress.
describe("carriesPasteMarker (a paste began or ended, even when nothing printable survives)", () => {
  it("recognises either bracketed-paste marker, with or without the ESC Ink strips", () => {
    for (const chunk of ["[200~", "[201~", `${ESC}[200~`, `${ESC}[201~`, "[200~1[201~", "before[201~"]) {
      expect(carriesPasteMarker(chunk), JSON.stringify(chunk)).toBe(true);
    }
  });

  it("plain typing, a lone digit and other escape sequences carry no marker", () => {
    for (const chunk of ["1", "2", "3", "ok do this instead", "", `${ESC}[31m`, "[<65;10;5M", "[202~", "200~"]) {
      expect(carriesPasteMarker(chunk), JSON.stringify(chunk)).toBe(false);
    }
  });
});

describe("the paste decoder emits sanitized payloads", () => {
  it("a bracketed paste of coloured log output arrives as plain text", () => {
    const decoder = createPasteDecoder();
    decoder.push(`${ESC}[200~`);
    const events = [
      ...decoder.push(`${ESC}[31mERROR${ESC}[0m build failed\nretry with ${ESC}[1m--verbose${ESC}[0m`),
      ...decoder.push(`${ESC}[201~`)
    ];
    expect(paste(events)).toBe("ERROR build failed\nretry with --verbose");
  });

  it("a paste delivered as ONE chunk is sanitized too", () => {
    const decoder = createPasteDecoder();
    expect(paste(decoder.push(`${ESC}[200~${ESC}[32mok${ESC}[0m\ndone${ESC}[201~`))).toBe("ok\ndone");
  });

  it("an UNBRACKETED multi-line paste is sanitized on the same rule", () => {
    const decoder = createPasteDecoder();
    expect(paste(decoder.push(`${ESC}[33mfirst${ESC}[0m\nsecond`))).toBe("first\nsecond");
  });

  it("a payload flushed after an unterminated paste is sanitized", () => {
    const decoder = createPasteDecoder();
    decoder.push(`${ESC}[200~`);
    decoder.push(`${ESC}[36mhalf a paste${ESC}[0m`);
    expect(paste(decoder.flush())).toBe("half a paste");
  });

  it("a paste of nothing but escape sequences emits NO event at all", () => {
    const decoder = createPasteDecoder();
    decoder.push(`${ESC}[200~`);
    decoder.push(`${ESC}[31m${ESC}[0m`);
    expect(decoder.push(`${ESC}[201~`)).toEqual([]);
  });

  it("text glued to the closing marker is sanitized, not dropped", () => {
    const decoder = createPasteDecoder();
    decoder.push(`${ESC}[200~`);
    decoder.push("payload");
    expect(decoder.push(`${ESC}[201~${BEL}trailing`)).toEqual([
      { kind: "paste", text: "payload" },
      { kind: "text", text: "trailing" }
    ]);
  });

  // The other half of the contract: sanitizing must not have touched the path ordinary keys take.
  // `raw` means "the decoder consumed nothing — replay the ORIGINAL chunk through the key reducer",
  // so every chord, arrow and newline sequence must still come back as `raw`/`newline`/`submit`.
  it("key chords, arrows and Enter are still handed through untouched", () => {
    const decoder = createPasteDecoder();
    expect(decoder.push(String.fromCharCode(3))).toEqual([{ kind: "raw" }]); // ctrl-C
    expect(decoder.push(String.fromCharCode(21))).toEqual([{ kind: "raw" }]); // ctrl-U
    expect(decoder.push(`${ESC}[A`)).toEqual([{ kind: "raw" }]); // ↑
    expect(decoder.push("hello")).toEqual([{ kind: "raw" }]);
    expect(decoder.push("\r")).toEqual([{ kind: "submit" }]);
    expect(decoder.push(`${ESC}\r`)).toEqual([{ kind: "newline" }]); // ⌥⏎
    expect(decoder.push("[27;2;13~")).toEqual([{ kind: "newline" }]); // ⇧⏎, ESC already stripped
  });

  it("a coalesced `typed line + Enter` chunk still submits the typed line", () => {
    const decoder = createPasteDecoder();
    expect(decoder.push("ship it\r")).toEqual([
      { kind: "text", text: "ship it" },
      { kind: "submit" }
    ]);
  });
});
