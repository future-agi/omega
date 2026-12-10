import { describe, expect, it } from "vitest";
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
  stringifyTerminalSafeJson
} from "./terminal-text-sanitizer.js";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(0x7f);
const C1_CSI = String.fromCharCode(0x9b);
const C1_ST = String.fromCharCode(0x9c);
const C1_OSC = String.fromCharCode(0x9d);
const BIDI_OVERRIDE = "\u202e";
const BIDI_CONTROLS = "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
const LINE_SEPARATOR = "\u2028";
const PARAGRAPH_SEPARATOR = "\u2029";

describe("sanitizeExternalTerminalText (QA #13 — line-mode model/tool output)", () => {
  it("strips an OSC window-title spoof and NUL bytes (the QA repro)", () => {
    const evil = `before ${ESC}]0;evil${BEL} middle ${NUL}after`;
    expect(sanitizeExternalTerminalText(evil)).toBe("before  middle after");
  });

  it("strips CSI screen-clear / cursor sequences and SGR colors injected by the model", () => {
    expect(sanitizeExternalTerminalText(`${ESC}[2J${ESC}[H gone`)).toBe(" gone");
    expect(sanitizeExternalTerminalText(`${ESC}[31mred${ESC}[0m text`)).toBe("red text");
  });

  it("strips ST-terminated OSC and DCS/APC device strings", () => {
    expect(sanitizeExternalTerminalText(`x${ESC}]0;spoof${ESC}\\y`)).toBe("xy");
    expect(sanitizeExternalTerminalText(`x${ESC}P+payload${ESC}\\y`)).toBe("xy");
    expect(sanitizeExternalTerminalText(`x${ESC}_apc${ESC}\\y`)).toBe("xy");
  });

  it("strips 8-bit C1 OSC/CSI sequences and C1 ST terminators", () => {
    const text = `a${C1_OSC}0;spoof${C1_ST}b${C1_CSI}31mc`;
    expect(sanitizeExternalTerminalText(text)).toBe("abc");
    expect(sanitizeExternalTerminalText(`x${ESC}]0;spoof${C1_ST}y`)).toBe("xy");
  });

  it("defuses an UNTERMINATED escape sequence (no BEL/ST ever arrives)", () => {
    const out = sanitizeExternalTerminalText(`x${ESC}]0;never-terminated`);
    expect(out).not.toContain(ESC);
    expect(out.startsWith("x")).toBe(true);
  });

  it("strips a bare ESC pair (e.g. ESC c full reset), DEL, C1, bidi, and Unicode separators", () => {
    expect(sanitizeExternalTerminalText(`a${ESC}cb`)).toBe("ab");
    expect(sanitizeExternalTerminalText(`a${DEL}b${String.fromCharCode(0x85)}c${BIDI_OVERRIDE}d${LINE_SEPARATOR}e${PARAGRAPH_SEPARATOR}f`)).toBe("abcdef");
  });

  it("preserves newlines and tabs so multi-line replies stay readable", () => {
    const text = `line one\n\tindented ${NUL}line two`;
    expect(sanitizeExternalTerminalText(text)).toBe("line one\n\tindented line two");
  });

  it("normalizes CRLF to LF and drops a lone CR (no line overwrite)", () => {
    expect(sanitizeExternalTerminalText(`a\r\nb${NUL}`)).toBe("a\nb");
    expect(sanitizeExternalTerminalText(`a\rb${NUL}`)).toBe("ab");
  });

  it("returns clean text unchanged (identity fast path)", () => {
    const clean = "totally normal reply\nwith two lines";
    expect(sanitizeExternalTerminalText(clean)).toBe(clean);
  });
});

describe("replaceControlCharsWithSpaces (shared notifier core)", () => {
  it("replaces every control char with a space, keeping visible text", () => {
    expect(replaceControlCharsWithSpaces(`x${ESC}]0;pwned${BEL}y`)).toBe("x ]0;pwned y");
    expect(replaceControlCharsWithSpaces("a\nb\tc")).toBe("a b c");
  });

  it("neutralizes DEL, C1 ST/CSI/OSC, bidi, and Unicode line separators", () => {
    const unsafe = `a${NUL}\n\t${DEL}${C1_ST}${C1_CSI}${C1_OSC}${BIDI_OVERRIDE}${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}b`;
    expect(replaceControlCharsWithSpaces(unsafe)).toBe(`a${" ".repeat(10)}b`);
  });

  it("neutralizes every C0, DEL, C1, and bidi control", () => {
    const c0 = String.fromCharCode(...Array.from({ length: 0x20 }, (_, code) => code));
    const c1 = String.fromCharCode(...Array.from({ length: 0x20 }, (_, offset) => 0x80 + offset));
    const unsafe = `${c0}${DEL}${c1}${BIDI_CONTROLS}`;

    expect(replaceControlCharsWithSpaces(unsafe)).toBe(" ".repeat(unsafe.length));
  });
});

describe("stringifyTerminalSafeJson", () => {
  it("escapes terminal-active literals while preserving exact JSON data", () => {
    const value = {
      payload: `esc${ESC} del${DEL} st${C1_ST} csi${C1_CSI} osc${C1_OSC} bidi${BIDI_OVERRIDE} lines${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}`
    };

    const serialized = stringifyTerminalSafeJson(value, 2);

    expect(serialized).toContain("\\u001b");
    expect(serialized).toContain("\\u007f");
    expect(serialized).toContain("\\u009b");
    expect(serialized).toContain("\\u009c");
    expect(serialized).toContain("\\u009d");
    expect(serialized).toContain("\\u2028");
    expect(serialized).toContain("\\u2029");
    expect(serialized).toContain("\\u202e");
    expect(serialized).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u);
    expect(JSON.parse(serialized)).toEqual(value);
  });
});
