import { describe, expect, it } from "vitest";
import {
  DECISION_MARKER_LEGEND_WORDS_PENDING,
  DecisionProjectionError,
  clipDecisionDisplay,
  hasHiddenDecisionText,
  isDecisionUnsafeCodePoint,
  layoutDecisionProjection,
  measureDecisionDisplay,
  pageDecisionDisplay,
  projectDecisionField,
  projectRedactedDecisionField,
  redactedPreviewText,
  serializeDecisionDisplayJson,
  serializeDecisionJson,
  type DecisionDisplay,
  type DecisionProjection
} from "./decision-surface-projection.js";

// Studio parity: UNKNOWN. ANSWER-r1.json, sha256
// 1d4d1cfc858c5067d58d360e1e0f5c0c169442c3f4f9a45cdc56326c18a9c8d5:
// no separate frozen Studio Cf table exists. The fi-security addendum ac058a28
// makes K1-CP-1 normative on its own. This fixture is NOT a Studio parity claim.
// Independent oracle copied from freeze 09c532df, never from the production table.
const RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x0008], [0x000b, 0x001f], [0x007f, 0x009f], [0x2028, 0x2029],
  [0x00ad, 0x00ad], [0x0600, 0x0605], [0x061c, 0x061c], [0x06dd, 0x06dd],
  [0x070f, 0x070f], [0x0890, 0x0891], [0x08e2, 0x08e2], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f],
  [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0x110bd, 0x110bd], [0x110cd, 0x110cd],
  [0x13430, 0x1343f], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a],
  [0xe0001, 0xe0001], [0xe0020, 0xe007f]
];
const ESC = String.fromCharCode(0x1b);
const oracleUnsafe = (cp: number): boolean =>
  (cp >= 0xd800 && cp <= 0xdfff) || RANGES.some(([lo, hi]) => lo <= cp && cp <= hi);
const escapeUnits = (text: string): string =>
  text.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const printable = (text: string): string => Array.from(text).filter((c) => !oracleUnsafe(c.codePointAt(0)!)).join("");
const display = (text: string): DecisionDisplay => layoutDecisionProjection(projectDecisionField("field", text));
const textTokens = (projection: DecisionProjection): string =>
  projection.tokens.flatMap((token) => token.kind === "text" ? [token.text] : []).join("");
const markerUnits = (projection: DecisionProjection): number[] =>
  projection.tokens.flatMap((token) => token.kind === "marker" ? [...token.units] : []);

function assertNoUnsafe(text: string): void {
  expect(Array.from(text).filter((c) => oracleUnsafe(c.codePointAt(0)!))).toEqual([]);
}

// Decode representation without treating a doubled original backslash as a marker.
function removeDisplayedMarkers(text: string): string {
  let result = "";
  for (let i = 0; i < text.length;) {
    if (text[i] !== "\\") { result += text[i]!; i++; }
    else if (text[i + 1] === "\\") { result += "\\"; i += 2; }
    else {
      expect(text.slice(i, i + 6)).toMatch(/^\\u[0-9a-f]{4}$/);
      i += 6;
    }
  }
  return result;
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

function expectProjectionError(run: () => unknown): void {
  expect(run).toThrow(DecisionProjectionError);
}

describe("K1 decision-surface projection contract", () => {
  it("K1-P01 marks every enumerated scalar with lowercase escapes per UTF-16 unit", () => {
    for (const [lo, hi] of RANGES) for (let cp = lo; cp <= hi; cp++) {
      const source = String.fromCodePoint(cp);
      const projection = projectDecisionField("member", source);
      expect(projection.hasHidden).toBe(true);
      expect(textTokens(projection)).toBe("");
      expect(markerUnits(projection)).toEqual(source.split("").map((c) => c.charCodeAt(0)));
      expect(layoutDecisionProjection(projection).text).toBe(escapeUnits(source));
      expect(measureDecisionDisplay(layoutDecisionProjection(projection)).sourceUnits).toBe(source.length);
    }
  });

  it("K1-P02 preserves every boundary neighbour outside the frozen set", () => {
    for (const [lo, hi] of RANGES) for (const cp of [lo - 1, hi + 1]) {
      if (cp < 0 || oracleUnsafe(cp)) continue;
      const source = String.fromCodePoint(cp);
      expect(isDecisionUnsafeCodePoint(cp)).toBe(false);
      expect(textTokens(projectDecisionField("neighbour", source))).toBe(source);
      expect(display(source).text).toBe(source);
    }
  });

  it("K1-P03 exhaustively matches the independent predicate over all Unicode code points", () => {
    const mismatches: number[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (isDecisionUnsafeCodePoint(cp) !== oracleUnsafe(cp)) mismatches.push(cp);
    }
    expect(mismatches).toEqual([]);
  });

  it("K1-P04 preserves LF and TAB; marks CR without normalizing a following LF", () => {
    expect(hasHiddenDecisionText("a\n\tb")).toBe(false);
    expect(display("a\r\n\tb").text).toBe("a\\u000d\n\tb");
    expect(hasHiddenDecisionText("\r\n")).toBe(true);
    expect(layoutDecisionProjection(projectDecisionField("preview", "a\r\n\tb"), "preview").text)
      .toBe("a\\u000d\n  b");
    expect(display("  a\n b  ").text).toBe("  a\n b  ");
  });

  it("K1-P05 preserves safe pairs and marks both units of each unsafe astral scalar", () => {
    const safe = String.fromCodePoint(0x1f600, 0x10000, 0x10ffff);
    expect(textTokens(projectDecisionField("safe", safe))).toBe(safe);
    expect(hasHiddenDecisionText(safe)).toBe(false);
    expect(display(String.fromCodePoint(0xe0001)).text).toBe("\\udb40\\udc01");
    expect(display(String.fromCodePoint(0x110bd)).text).toBe("\\ud804\\udcbd");
  });

  it("K1-P06 marks every isolated high or low surrogate", () => {
    for (let cp = 0xd800; cp <= 0xdfff; cp++) {
      const source = String.fromCharCode(cp);
      expect(display(source).text).toBe(escapeUnits(source));
      expect(hasHiddenDecisionText(source)).toBe(true);
    }
    expect(display("\ud800\ud800\udc00\udc00").text).toBe("\\ud800\ud800\udc00\\udc00");
  });

  it("K1-P07 never pairs surrogate units or parses terminal sequences across fields", () => {
    const parts = ["\ud83d", "\ude00", ESC, "]0;visible", "\u0007", "\\", "u001b"];
    const projected = parts.map((part, i) => projectDecisionField(`argv/${i}`, part));
    expect(projected.map((p) => layoutDecisionProjection(p).text).join(""))
      .toBe("\\ud83d\\ude00\\u001b]0;visible\\u0007\\\\u001b");
    expect(projected.map((p) => p.fieldId)).toEqual(parts.map((_, i) => `argv/${i}`));
  });

  it("K1-P08 keeps OSC, DCS, CSI, C1 and unterminated printable payloads", () => {
    const fixtures: readonly (readonly [string, string])[] = [
      [`safe${ESC}]0;evil\u0007text`, "safe\\u001b]0;evil\\u0007text"],
      [`x${ESC}P+payload${ESC}\\y`, "x\\u001bP+payload\\u001b\\\\y"],
      [`${ESC}[31mred${ESC}[0m`, "\\u001b[31mred\\u001b[0m"],
      ["\u009d0;title\u009c\u009b31m", "\\u009d0;title\\u009c\\u009b31m"],
      [`x${ESC}]0;unterminated`, "x\\u001b]0;unterminated"],
      [`${ESC}creset`, "\\u001bcreset"]
    ];
    for (const [source, expected] of fixtures) {
      expect(display(source).text).toBe(expected);
      expect(textTokens(projectDecisionField("fixture", source))).toBe(printable(source));
    }
  });

  it("K1-P09 preserves seeded random printable order at token and display seams", () => {
    const atoms = ["a", "Z", " ", "\n", "\t", "\\", "u001b", "[31m", "]", "P", "0;", "e\u0301",
      "\u2065", "\u200d", "\ufe0f", "\u00a0", "\ud83d\ude00", "\ud800", "\udfff", "\udb40\udc01",
      ESC, "\u0007", "\u009b", "\u009c", "\u009d", "\r", "\u2028"];
    for (const seed of [1, 0x13579bdf, 0x9e3779b9, 0xffffffff]) {
      const next = random(seed);
      for (let sample = 0; sample < 100; sample++) {
        let source = "";
        for (let i = 0; i < 64; i++) source += (next() % 5 === 0)
          ? String.fromCharCode(next() & 0xffff) : atoms[next() % atoms.length]!;
        const projection = projectDecisionField(`seed/${seed}/${sample}`, source);
        const rendered = layoutDecisionProjection(projection);
        expect(textTokens(projection)).toBe(printable(source));
        expect(removeDisplayedMarkers(rendered.text)).toBe(printable(source));
        assertNoUnsafe(rendered.text);
        expect(measureDecisionDisplay(rendered).sourceUnits).toBe(source.length);
      }
    }
  });

  it("K1-P10 distinguishes literal backslashes from generated escapes; legend is explicitly pending", () => {
    expect(display(ESC).text).toBe("\\u001b");
    expect(display("\\u001b").text).toBe("\\\\u001b");
    expect(display(`\\${ESC}`).text).toBe("\\\\\\u001b");
    expect(hasHiddenDecisionText("\\u001b")).toBe(false);
    expect(DECISION_MARKER_LEGEND_WORDS_PENDING).toBeNull();
  });

  it("K1-P11 keeps combining marks, variation selectors and ordinary Unicode exact", () => {
    const source = "e\u0301\u20dd\ufe0f\u2065\ue000\ufdd0\uffff\ud83d\ude00";
    expect(display(source).text).toBe(source);
    expect(textTokens(projectDecisionField("unicode", source))).toBe(source);
  });

  it("K1-P12 maps expanded markers, doubled backslashes and preview TAB to original units", () => {
    const rendered = layoutDecisionProjection(projectDecisionField("mapped", `a${ESC}\\\t\ud83d\ude00`), "preview");
    expect(rendered.text).toBe("a\\u001b\\\\  \ud83d\ude00");
    expect(rendered.spans.map((s) => [s.sourceStart, s.sourceEnd, s.displayStart, s.displayEnd]))
      .toEqual([[0, 1, 0, 1], [1, 2, 1, 7], [2, 3, 7, 9], [3, 4, 9, 11], [4, 6, 11, 13]]);
    expect(rendered.spans.every((s) => s.fieldId === "mapped")).toBe(true);
    expect(measureDecisionDisplay(rendered)).toEqual({ sourceUnits: 6, displayUnits: 13, complete: true });
  });

  it("K1-P13 clips by original-unit budget and never cuts a scalar or expanded marker", () => {
    const rendered = display(`a${ESC}\udb40\udc01z`);
    expect(clipDecisionDisplay(rendered, 2).text).toBe("a\\u001b");
    expect(clipDecisionDisplay(rendered, 3).text).toBe("a\\u001b");
    expect(clipDecisionDisplay(rendered, 4).text).toBe("a\\u001b\\udb40\\udc01");
    expect(clipDecisionDisplay(rendered, 0).text).toBe("");
    expect(measureDecisionDisplay(clipDecisionDisplay(rendered, 3)))
      .toEqual({ sourceUnits: 2, displayUnits: 7, complete: false });
    expect(measureDecisionDisplay(clipDecisionDisplay(rendered, 99)).complete).toBe(true);
  });

  it("K1-P14 pages by source units with exact coverage despite marker expansion", () => {
    const rendered = display(`a${ESC}\udb40\udc01z`);
    const pages = pageDecisionDisplay(rendered, 2);
    expect(pages.map((p) => p.text)).toEqual(["a\\u001b", "\\udb40\\udc01", "z"]);
    expect(pages.map((p) => [p.sourceStart, p.sourceEnd])).toEqual([[0, 2], [2, 4], [4, 5]]);
    expect(pages.map((p) => measureDecisionDisplay(p).sourceUnits)).toEqual([2, 2, 1]);
    expect(pages.map((p) => p.text).join("")).toBe(rendered.text);
    expect(pages[1]!.spans[0]!.displayStart).toBe(0);
    expectProjectionError(() => pageDecisionDisplay(rendered, 1));
  });

  it("K1-P15 refuses missing, forged, changed or serialized-away provenance", () => {
    const rendered = display(ESC);
    for (const missing of [{ text: rendered.text }, { ...rendered, spans: [] }, JSON.parse(JSON.stringify(rendered))]) {
      expectProjectionError(() => measureDecisionDisplay(missing as DecisionDisplay));
      expectProjectionError(() => clipDecisionDisplay(missing as DecisionDisplay, 1));
      expectProjectionError(() => pageDecisionDisplay(missing as DecisionDisplay, 1));
    }
    expectProjectionError(() => layoutDecisionProjection({ ...projectDecisionField("f", "a") }));
  });

  it("K1-P16 rejects invalid fields, scalar arguments, layout and budgets", () => {
    for (const cp of [-1, 0x110000, 0.5, NaN, Infinity]) expectProjectionError(() => isDecisionUnsafeCodePoint(cp));
    expectProjectionError(() => projectDecisionField("", "a"));
    expectProjectionError(() => projectDecisionField("f", 4 as unknown as string));
    expectProjectionError(() => layoutDecisionProjection(projectDecisionField("f", "a"), "fold" as "preview"));
    for (const budget of [-1, 0.5, NaN, Infinity]) {
      expectProjectionError(() => clipDecisionDisplay(display("a"), budget));
      expectProjectionError(() => pageDecisionDisplay(display("a"), budget));
    }
    expectProjectionError(() => pageDecisionDisplay(display("a"), 0));
  });

  it("K1-P17 freezes tokens, marker units, displays and their span maps", () => {
    const projection = projectDecisionField("f", ESC);
    const rendered = layoutDecisionProjection(projection);
    expect(Object.isFrozen(projection)).toBe(true);
    expect(Object.isFrozen(projection.tokens)).toBe(true);
    expect(Object.isFrozen(projection.tokens[0])).toBe(true);
    const token = projection.tokens[0]!;
    if (token.kind === "marker") expect(Object.isFrozen(token.units)).toBe(true);
    expect(Object.isFrozen(rendered)).toBe(true);
    expect(Object.isFrozen(rendered.spans)).toBe(true);
    expect(Object.isFrozen(rendered.spans[0])).toBe(true);
  });

  it("K1-P18 handles empty fields and does not upgrade clipped coverage when paged again", () => {
    expect(measureDecisionDisplay(display(""))).toEqual({ sourceUnits: 0, displayUnits: 0, complete: true });
    expect(pageDecisionDisplay(display(""), 2)).toHaveLength(1);
    const clipped = clipDecisionDisplay(display(`a${ESC}b`), 2);
    expect(pageDecisionDisplay(clipped, 9)[0]!.complete).toBe(false);
    expect(clipDecisionDisplay(clipped, 99).complete).toBe(false);
  });

  it("K1-P19 serializes semantic JSON back to redacted originals, not marker text", () => {
    const original = { value: ESC, literal: "\\u001b", quote: '"\\\n\t', nested: [true, null, 4, -2.5] };
    const before = JSON.stringify(original);
    const encoded = serializeDecisionJson(original);
    expect(JSON.parse(encoded)).toEqual(original);
    expect(encoded).toContain('"value":"\\u001b"');
    expect(encoded).toContain('"literal":"\\\\u001b"');
    expect(JSON.stringify(original)).toBe(before);
    assertNoUnsafe(encoded);
  });

  it("K1-P20 escapes every unsafe scalar and isolated surrogate in JSON keys and values", () => {
    const members: string[] = [];
    for (const [lo, hi] of RANGES) for (let cp = lo; cp <= hi; cp++) members.push(String.fromCodePoint(cp));
    for (let cp = 0xd800; cp <= 0xdfff; cp++) members.push(String.fromCharCode(cp));
    for (const member of members) {
      const source = { [member]: member };
      const encoded = serializeDecisionJson(source);
      expect(encoded).toBe(`{"${escapeUnits(member)}":"${escapeUnits(member)}"}`);
      expect(JSON.parse(encoded)).toEqual(source);
      assertNoUnsafe(encoded);
    }
  });

  it("K1-P21 keeps semantic JSON LF/TAB quoting and valid safe pairs independent of display layout", () => {
    expect(serializeDecisionJson("a\r\n\tb")).toBe('"a\\u000d\\n\\tb"');
    expect(serializeDecisionJson("\ud83d\ude00")).toBe('"\ud83d\ude00"');
    expect(serializeDecisionJson(["\ud83d", "\ude00"]))
      .toBe('["\\ud83d","\\ude00"]');
    expect(serializeDecisionJson({ z: 0, a: 1 })).toBe('{"z":0,"a":1}');
  });

  it("K1-P22 separates display-string JSON from semantic JSON and never double-encodes JSON", () => {
    const original = { [ESC]: `\\${ESC}\t`, number: 7 };
    const encoded = serializeDecisionDisplayJson(original, "preview");
    expect(JSON.parse(encoded)).toEqual({ "\\u001b": "\\\\\\u001b  ", number: 7 });
    expect(JSON.parse(serializeDecisionJson(original))).toEqual(original);
    assertNoUnsafe(encoded);
    expect(serializeDecisionDisplayJson("\\u001b")).toBe(JSON.stringify("\\\\u001b"));
  });

  it("K1-P23 rejects non-JSON values, cycles, getters and custom serializers without invoking them", () => {
    let invoked = 0;
    const getter = Object.defineProperty({}, "value", { enumerable: true, get() { invoked++; return "x"; } });
    const custom = { toJSON() { invoked++; return "x"; } };
    const cycle: Record<string, unknown> = {}; cycle["self"] = cycle;
    const sparse = new Array(2);
    const symbol = { [Symbol("unsupported")]: "x" };
    const extra = Object.assign(["x"], { note: "omitted" });
    for (const value of [undefined, NaN, Infinity, 1n, () => "x", getter, custom, cycle, sparse, symbol, extra, new Date(0)]) {
      expectProjectionError(() => serializeDecisionJson(value));
      expectProjectionError(() => serializeDecisionDisplayJson(value));
    }
    expect(invoked).toBe(0);
  });

  it("K1-P24 treats __proto__ as a data key and permits shared acyclic subtrees", () => {
    const source = JSON.parse('{"__proto__":{"x":"\\u001b"},"constructor":"safe"}');
    expect(JSON.parse(serializeDecisionJson(source))).toEqual(source);
    expect(JSON.parse(serializeDecisionDisplayJson(source))).toEqual(JSON.parse('{"__proto__":{"x":"\\\\u001b"},"constructor":"safe"}'));
    const shared = { value: ESC };
    expect(JSON.parse(serializeDecisionJson([shared, shared]))).toEqual([shared, shared]);
  });

  it("K1-P25 redacts ORIGINAL text before projection and retains original hidden provenance", () => {
    const original = `aS${ESC}ECRETz`;
    let observed = "";
    const projection = projectRedactedDecisionField("secret", original, (text) => {
      observed = text;
      return [{ start: 1, end: text.length - 1, replacement: "[masked]" }];
    });
    expect(observed).toBe(original);
    expect(projection.hasHidden).toBe(true);
    expect(layoutDecisionProjection(projection).text).toBe("a[masked]z");
    expect(markerUnits(projection)).toEqual([]);
    expect(original).toBe(`aS${ESC}ECRETz`);
  });

  it("K1-P26 maps a redaction replacement atom to its original span, not replacement length", () => {
    const long = `${"a".repeat(300_000)}SECRET${"b".repeat(300_000)}`;
    const whole = projectRedactedDecisionField("r", long, () => [{ start: 300_000, end: 300_006, replacement: "[masked]" }]);
    expect(layoutDecisionProjection(whole).text).toBe(long.replace("SECRET", "[masked]"));
    const projection = projectRedactedDecisionField("r", "abcd", () => [{ start: 1, end: 3, replacement: "[masked]" }]);
    const rendered = layoutDecisionProjection(projection);
    expect(rendered.spans.map((s) => [s.sourceStart, s.sourceEnd, s.displayStart, s.displayEnd]))
      .toEqual([[0, 1, 0, 1], [1, 3, 1, 9], [3, 4, 9, 10]]);
    expect(clipDecisionDisplay(rendered, 2).text).toBe("a");
    expect(pageDecisionDisplay(rendered, 2).map((p) => p.text)).toEqual(["a", "[masked]", "d"]);
    expect(measureDecisionDisplay(rendered).sourceUnits).toBe(4);
  });

  it("K1-P27 refuses redaction errors, gaps in provenance, overlaps and split surrogate boundaries", () => {
    expectProjectionError(() => projectRedactedDecisionField("r", "abcd", () => { throw new Error("policy"); }));
    for (const spans of [
      [{ start: -1, end: 2, replacement: "x" }], [{ start: 0, end: 5, replacement: "x" }],
      [{ start: 1, end: 1, replacement: "x" }], [{ start: 0, end: 2, replacement: "" }],
      [{ start: 0, end: 3, replacement: "x" }, { start: 2, end: 4, replacement: "y" }]
    ]) expectProjectionError(() => projectRedactedDecisionField("r", "abcd", () => spans));
    expectProjectionError(() => projectRedactedDecisionField("r", "\ud83d\ude00", () => [{ start: 0, end: 1, replacement: "x" }]));
    expectProjectionError(() => projectRedactedDecisionField("r", "a", () => undefined as never));
  });

  it("K1-P28 projects replacement payloads independently and does not manufacture pairs across redaction seams", () => {
    const projection = projectRedactedDecisionField("r", "a\udc00", () => [{ start: 0, end: 1, replacement: "\ud800" }]);
    expect(layoutDecisionProjection(projection).text).toBe("\\ud800\\udc00");
    const injected = projectRedactedDecisionField("r", "ab", () => [{ start: 0, end: 1, replacement: ESC }]);
    expect(injected.hasHidden).toBe(true);
    expect(layoutDecisionProjection(injected).text).toBe("\\u001bb");
  });

  it("K1-P29 preserves primitive negative zero in semantic JSON", () => {
    const original: unknown = JSON.parse("-0");
    expect(Object.is(original, -0)).toBe(true);
    const encoded = serializeDecisionJson(original);
    expect(encoded).toBe("-0");
    expect(Object.is(JSON.parse(encoded), -0)).toBe(true);
    expect(serializeDecisionJson(0)).toBe("0");
    expect(Object.is(JSON.parse(serializeDecisionJson(0)), 0)).toBe(true);
  });

  it("K1-P30 preserves primitive negative zero in both display JSON layouts", () => {
    for (const layout of ["verbatim", "preview"] as const) {
      const encoded = serializeDecisionDisplayJson(-0, layout);
      expect(encoded).toBe("-0");
      expect(Object.is(JSON.parse(encoded), -0)).toBe(true);
      expect(serializeDecisionDisplayJson(0, layout)).toBe("0");
      expect(Object.is(JSON.parse(serializeDecisionDisplayJson(0, layout)), 0)).toBe(true);
    }
  });

  it("K1-P31 preserves nested object and array negative zeros in semantic JSON", () => {
    const original = { n: -0, nested: [0, -0, { n: -0 }], finite: -2.5 };
    const encoded = serializeDecisionJson(original);
    expect(encoded).toBe('{"n":-0,"nested":[0,-0,{"n":-0}],"finite":-2.5}');
    const parsed = JSON.parse(encoded);
    expect(Object.is(parsed.n, -0)).toBe(true);
    expect(Object.is(parsed.nested[0], 0)).toBe(true);
    expect(Object.is(parsed.nested[1], -0)).toBe(true);
    expect(Object.is(parsed.nested[2].n, -0)).toBe(true);
    expect(parsed.finite).toBe(-2.5);
    expect(Object.is(original.n, -0)).toBe(true);
  });

  it("K1-P32 preserves nested object and array negative zeros in both display JSON layouts", () => {
    const original = { n: -0, nested: [0, -0, { n: -0 }], finite: -2.5 };
    for (const layout of ["verbatim", "preview"] as const) {
      const encoded = serializeDecisionDisplayJson(original, layout);
      expect(encoded).toBe('{"n":-0,"nested":[0,-0,{"n":-0}],"finite":-2.5}');
      const parsed = JSON.parse(encoded);
      expect(Object.is(parsed.n, -0)).toBe(true);
      expect(Object.is(parsed.nested[0], 0)).toBe(true);
      expect(Object.is(parsed.nested[1], -0)).toBe(true);
      expect(Object.is(parsed.nested[2].n, -0)).toBe(true);
      expect(parsed.finite).toBe(-2.5);
    }
    expect(Object.is(original.n, -0)).toBe(true);
  });

  it("K1-P33 still rejects primitive and nested non-finite numbers in both JSON encoders", () => {
    const encoders = [
      serializeDecisionJson,
      (value: unknown) => serializeDecisionDisplayJson(value),
      (value: unknown) => serializeDecisionDisplayJson(value, "preview")
    ];
    for (const encode of encoders) for (const number of [NaN, Infinity, -Infinity]) {
      for (const value of [number, { n: number }, [0, { n: number }]]) {
        expectProjectionError(() => encode(value));
        expect(() => encode(value)).toThrow("K1_JSON_INVALID");
      }
    }
  });

  it("K1-P34 retains original hidden provenance in full, marker-free clipped and empty displays", () => {
    for (const layout of ["verbatim", "preview"] as const) {
      const rendered = layoutDecisionProjection(projectDecisionField("hidden", `ab${ESC}cd`), layout);
      expect(rendered.text).toBe(`ab${escapeUnits(ESC)}cd`);
      expect(rendered.hasHidden).toBe(true);
      const clipped = clipDecisionDisplay(rendered, 2);
      expect(clipped.text).toBe("ab");
      expect(clipped.hasHidden).toBe(true);
      const empty = clipDecisionDisplay(rendered, 0);
      expect(empty.text).toBe("");
      expect(empty.hasHidden).toBe(true);
    }
  });

  it("K1-P35 retains original hidden provenance on every page including marker-free pages", () => {
    for (const layout of ["verbatim", "preview"] as const) {
      const rendered = layoutDecisionProjection(projectDecisionField("hidden-pages", `ab${ESC}cd`), layout);
      const pages = pageDecisionDisplay(rendered, 2);
      expect(pages.map((page) => page.text)).toEqual(["ab", `${escapeUnits(ESC)}c`, "d"]);
      expect(pages.map((page) => page.hasHidden)).toEqual([true, true, true]);
      for (const page of pages) {
        expect(page.hasHidden).toBe(true);
        expect(clipDecisionDisplay(page, 0).hasHidden).toBe(true);
      }
    }
  });

  it("K1-P36 retains original hidden provenance when the hidden unit is fully masked before clipping and paging", () => {
    for (const layout of ["verbatim", "preview"] as const) {
      const projection = projectRedactedDecisionField("masked-hidden", `ab${ESC}cd`, () => [
        { start: 2, end: 3, replacement: "[masked]" }
      ]);
      const rendered = layoutDecisionProjection(projection, layout);
      expect(rendered.text).toBe("ab[masked]cd");
      expect(rendered.hasHidden).toBe(true);
      for (const [budget, text] of [[0, ""], [2, "ab"], [3, "ab[masked]"]] as const) {
        const clipped = clipDecisionDisplay(rendered, budget);
        expect(clipped.text).toBe(text);
        expect(clipped.hasHidden).toBe(true);
      }
      const pages = pageDecisionDisplay(rendered, 2);
      expect(pages.map((page) => page.text)).toEqual(["ab", "[masked]c", "d"]);
      expect(pages.map((page) => page.hasHidden)).toEqual([true, true, true]);
      for (const page of pages) expect(page.hasHidden).toBe(true);
    }
  });

  it("K1-P37 retains original hidden provenance after the entire original is masked", () => {
    for (const layout of ["verbatim", "preview"] as const) {
      const projection = projectRedactedDecisionField("fully-masked", `ab${ESC}cd`, () => [
        { start: 0, end: 5, replacement: "[masked]" }
      ]);
      const rendered = layoutDecisionProjection(projection, layout);
      expect(rendered.text).toBe("[masked]");
      expect(rendered.hasHidden).toBe(true);
      for (const [budget, text] of [[0, ""], [2, ""], [5, "[masked]"]] as const) {
        const clipped = clipDecisionDisplay(rendered, budget);
        expect(clipped.text).toBe(text);
        expect(clipped.hasHidden).toBe(true);
        const pages = pageDecisionDisplay(clipped, 5);
        expect(pages.map((page) => page.text)).toEqual([text]);
        expect(pages.map((page) => page.hasHidden)).toEqual([true]);
      }
      const pages = pageDecisionDisplay(rendered, 5);
      expect(pages.map((page) => page.text)).toEqual(["[masked]"]);
      expect(pages.map((page) => page.hasHidden)).toEqual([true]);
    }
  });

  it("K1-P38 keeps safe-input provenance false through full, clipped, empty and paged displays", () => {
    for (const original of ["", "abcd", String.raw`\u001b`, "\n\t"]) {
      for (const layout of ["verbatim", "preview"] as const) {
        const rendered = layoutDecisionProjection(projectDecisionField("safe", original), layout);
        expect(rendered.hasHidden).toBe(false);
        for (const budget of [0, 2, original.length]) {
          const clipped = clipDecisionDisplay(rendered, budget);
          expect(clipped.hasHidden).toBe(false);
          const pages = pageDecisionDisplay(clipped, 2);
          expect(pages.length).toBeGreaterThan(0);
          for (const page of pages) expect(page.hasHidden).toBe(false);
        }
        const pages = pageDecisionDisplay(rendered, 2);
        expect(pages.length).toBeGreaterThan(0);
        for (const page of pages) expect(page.hasHidden).toBe(false);
      }
    }
  });

  it("K1-P39 keeps fully masked safe-input provenance false through clipping and paging", () => {
    for (const layout of ["verbatim", "preview"] as const) {
      const projection = projectRedactedDecisionField("safe-masked", "abcd", () => [
        { start: 0, end: 4, replacement: "[masked]" }
      ]);
      const rendered = layoutDecisionProjection(projection, layout);
      expect(rendered.text).toBe("[masked]");
      expect(rendered.hasHidden).toBe(false);
      for (const [budget, text] of [[0, ""], [2, ""], [4, "[masked]"]] as const) {
        const clipped = clipDecisionDisplay(rendered, budget);
        expect(clipped.text).toBe(text);
        expect(clipped.hasHidden).toBe(false);
        const pages = pageDecisionDisplay(clipped, 4);
        expect(pages.map((page) => page.text)).toEqual([text]);
        expect(pages.map((page) => page.hasHidden)).toEqual([false]);
      }
      const pages = pageDecisionDisplay(rendered, 4);
      expect(pages.map((page) => page.text)).toEqual(["[masked]"]);
      expect(pages.map((page) => page.hasHidden)).toEqual([false]);
    }
  });
});

describe("large fields", () => {
  // Each scalar is one atom: spreading them into push() overflowed the call stack past ~125K.
  it("projects a field of 200K scalars, with and without a redaction", () => {
    const original = "x".repeat(200_000);
    expect(projectRedactedDecisionField("f", original, () => []).tokens).toHaveLength(200_000);
    const redacted = projectRedactedDecisionField("f", original, () => [{ start: 100_000, end: 100_010, replacement: "#" }]);
    expect(redacted.tokens).toHaveLength(200_000 - 10 + 1);
    expect(layoutDecisionProjection(redacted).text).toBe(`${"x".repeat(100_000)}#${"x".repeat(99_990)}`);
  });
});

describe("the text of a preview without its map", () => {
  const pieces = ["a", "word ", "\\", "\t", "\n", "\u0000", "\u200b", "\u202e", "\u00ad", "\ud800", "\udc00", "\u{1f469}\u200d\u{1f467}", "\u{e0041}", "\u4e16", "\u{1d173}"];
  it("is the same as with it", () => {
    let state = 7;
    const next = (below: number): number => (state = (state * 48_271) % 2_147_483_647) % below;
    const text = (most: number): string => Array.from({ length: next(most) }, () => pieces[next(pieces.length)]!).join("");
    for (let round = 0; round < 400; round += 1) {
      const parts = Array.from({ length: 1 + next(4) }, () => [text(12), `S${text(4)}S`, `[${text(3)}]`] as const);
      let original = "";
      const redactions = parts.map(([before, secret, replacement]) => {
        const start = original.length + before.length;
        original += `${before}${secret}`;
        return { start, end: original.length, replacement };
      }).filter(({ start, end }) => !splitsPair(original, start) && !splitsPair(original, end));
      const withMap = layoutDecisionProjection(projectRedactedDecisionField("f", original, () => redactions), "preview").text;
      expect(redactedPreviewText(original, redactions), JSON.stringify(original)).toBe(withMap);
    }
  });
  const splitsPair = (text: string, at: number): boolean => /[\ud800-\udbff]/u.test(text[at - 1] ?? "") && /[\udc00-\udfff]/u.test(text[at] ?? "");

  it("refuses the same redactions", () => {
    for (const spans of [[{ start: 2, end: 1, replacement: "x" }], [{ start: 0, end: 9, replacement: "x" }], [{ start: 0, end: 1, replacement: "" }],
      [{ start: 1, end: 3, replacement: "x" }, { start: 2, end: 4, replacement: "x" }]]) expectProjectionError(() => redactedPreviewText("abcd", spans));
  });

  it("is made at once for 900,000 characters", () => {
    const long = "const value = compute(1); // the quick brown fox\n".repeat(18_000);
    const from = performance.now();
    expect(redactedPreviewText(long, [])).toBe(long);
    expect(performance.now() - from).toBeLessThan(500);
  });
});
