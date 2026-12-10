import { beforeAll, describe, expect, it } from "vitest";
// Independent frozen contract types let the RED tree build without the missing
// production module. They define no runtime implementation or permitting mock.
import type { DecisionProjection, DecisionRedaction, DecisionLayout } from "./decision-surface-projection.js";
interface K1SourceSpan {
  readonly fieldId: string;
  readonly sourceStart: number;
  readonly sourceEnd: number;
}
type K1Source =
  | { readonly kind: "original"; readonly path: readonly (string | number)[] }
  | { readonly kind: "derived"; readonly operation: string; readonly parents: readonly K1SourceSpan[] }
  | { readonly kind: "lost-boundary"; readonly receivedPath: readonly (string | number)[]; readonly reason: string };
interface K1FieldInput {
  readonly fieldId: string;
  readonly original: string;
  readonly source: K1Source;
  readonly role: "text" | "json-key" | "json-value";
  readonly originalKey?: string;
  readonly forceMask?: boolean;
}
interface K1OriginalField extends K1FieldInput {
  readonly projection: DecisionProjection;
  readonly redactions: readonly DecisionRedaction[];
  readonly hasHidden: boolean;
}
type K1Part =
  | { readonly kind: "literal"; readonly text: string }
  | ({ readonly kind: "field"; readonly encoding: "text" | "json-string" } & K1SourceSpan);
type K1Slot = "command" | "detail" | "origin" | "tool" | "risk" | "factor" | "reason" | "sandbox" | "choices" | "kind" | "destination" | "error" | "plan";
interface K1Line {
  readonly lineId: string;
  readonly tone: "plain" | "add" | "del" | "hunk" | "note";
  readonly parts: readonly K1Part[];
}
interface K1Section {
  readonly slot: K1Slot;
  readonly lines: readonly K1Line[];
}
interface K1Requirement {
  readonly requirementId: string;
  readonly lineIds: readonly string[];
  readonly spans: readonly K1SourceSpan[];
}
interface K1ByteAtom extends K1SourceSpan {
  readonly domainId: string;
  readonly byteStart: number;
  readonly byteEnd: number;
}
interface K1ByteDomain {
  readonly domainId: string;
  readonly kind: "shell-request-utf8" | "argv-element-utf8" | "file-input-utf8";
  readonly semanticPath: readonly (string | number)[];
  readonly totalBytes: number;
  readonly atoms: readonly K1ByteAtom[];
}
type K1Problem = "missing-source" | "lost-boundary" | "invalid-redaction" | "projection-failed" | "missing-required-change" | "budget-exceeded" | "unsupported-transform" | "invalid-identity";
interface K1SemanticIdentity {
  readonly authority: object;
  readonly revision: object;
  readonly origin: "local" | "background" | "remote";
  readonly semanticKind: "shell" | "argv" | "tool" | "plan" | "remote";
  readonly raw: unknown;
}
interface K1DisplayInput {
  readonly fields: readonly K1FieldInput[];
  readonly sections: readonly K1Section[];
  readonly required: readonly K1Requirement[];
  readonly byteDomains: readonly K1ByteDomain[];
  readonly inheritedHidden: boolean;
  readonly problems: readonly K1Problem[];
}
interface K1DisplayEnvelope {
  readonly version: "k1-display/v1";
  readonly status: "complete" | "blocked";
  readonly fields: readonly K1OriginalField[];
  readonly sections: readonly K1Section[];
  readonly required: readonly K1Requirement[];
  readonly byteDomains: readonly K1ByteDomain[];
  readonly hasHidden: boolean;
  readonly problems: readonly K1Problem[];
}
interface K1DisplayCarrier {
  readonly decisionIdentity?: K1SemanticIdentity;
  readonly decisionDisplay?: K1DisplayEnvelope;
}
type K1RedactField = (field: K1FieldInput) => readonly DecisionRedaction[];
interface K1RenderedSpan extends K1SourceSpan {
  readonly atomId: string;
  readonly lineId: string;
  readonly displayStart: number;
  readonly displayEnd: number;
}
interface K1RenderedSection {
  readonly text: string;
  readonly spans: readonly K1RenderedSpan[];
  readonly hasHidden: boolean;
  readonly complete: boolean;
  readonly summaryOnly: boolean;
}
interface K1PaintFragment {
  readonly rowId: string;
  readonly lineId: string;
  readonly atomId: string;
  readonly atomDisplayStart: number;
  readonly atomDisplayEnd: number;
  readonly atomDisplayUnits: number;
  readonly source: K1SourceSpan;
}
interface K1ReviewReceipt {
  readonly identity: K1SemanticIdentity;
  readonly envelope: K1DisplayEnvelope;
  readonly geometry: string;
  readonly painted: readonly K1PaintFragment[];
  readonly paintFits: boolean;
  readonly warningFits: boolean;
  readonly legendFits: boolean;
}

type Api = {
  createK1Identity: (raw: unknown, semanticKind: K1SemanticIdentity["semanticKind"], origin: K1SemanticIdentity["origin"]) => K1SemanticIdentity;
  buildK1Display: (identity: K1SemanticIdentity, input: K1DisplayInput, redact: K1RedactField) => K1DisplayEnvelope;
  extendK1Display: (identity: K1SemanticIdentity, baseIdentity: K1SemanticIdentity, base: K1DisplayEnvelope, addition: K1DisplayInput, redact: K1RedactField) => K1DisplayEnvelope;
  isK1DisplayFor: (identity: unknown, display: unknown) => boolean;
  k1OriginalRedactions: (field: K1FieldInput) => readonly DecisionRedaction[];
  renderK1Section: (display: K1DisplayEnvelope, slot: K1Slot, layout: DecisionLayout, summary?: "single-line") => K1RenderedSection;
  k1ReviewedBytes: (display: K1DisplayEnvelope, domainId: string, painted: readonly K1PaintFragment[]) => { readonly shownBytes: number; readonly totalBytes: number };
  recordK1Review: (receipt: K1ReviewReceipt) => void;
  k1GrantReady: (identity: K1SemanticIdentity, display: K1DisplayEnvelope) => boolean;
};

let loaded: Api | undefined;
beforeAll(async () => {
  const path = "./decision-surface-envelope.js";
  try { loaded = await import(path) as Api; } catch { loaded = undefined; }
});
function api(): Api {
  expect(loaded, "K1 shared runtime must exist (RED control)").toBeDefined();
  return loaded!;
}
const noRedactions = () => [];
function span(fieldId: string, sourceStart: number, sourceEnd: number): K1SourceSpan {
  return { fieldId, sourceStart, sourceEnd };
}
function domain(original: string, fieldId = "f0", domainId = "d0", path: readonly (string | number)[] = ["command"]): K1ByteDomain {
  let units = 0, bytes = 0;
  const atoms = [...original].map((scalar) => {
    const atom = { ...span(fieldId, units, units + scalar.length), domainId,
      byteStart: bytes, byteEnd: bytes + Buffer.byteLength(scalar) };
    units += scalar.length; bytes = atom.byteEnd;
    return atom;
  });
  return { domainId, kind: "shell-request-utf8", semanticPath: path, totalBytes: bytes, atoms };
}
function input(original: string): K1DisplayInput {
  const full = span("f0", 0, original.length);
  return {
    fields: [{ fieldId: "f0", original, source: { kind: "original", path: ["command"] }, role: "text" }],
    sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain", parts: [{ kind: "field", encoding: "text", ...full }] }] }],
    required: [{ requirementId: "r0", lineIds: ["l0"], spans: [full] }],
    byteDomains: [domain(original)], inheritedHidden: false, problems: []
  };
}
function fixture(original = "echo ok", raw = { command: original }) {
  const a = api();
  const identity = a.createK1Identity(raw, "shell", "local");
  const display = a.buildK1Display(identity, input(original), noRedactions);
  return { a, identity, display, raw };
}
function fragments(section: K1RenderedSection): K1PaintFragment[] {
  return section.spans.map((source) => ({ rowId: `row-${source.lineId}`, lineId: source.lineId,
    atomId: source.atomId, atomDisplayStart: 0, atomDisplayEnd: source.displayEnd - source.displayStart,
    atomDisplayUnits: source.displayEnd - source.displayStart, source }));
}
function receipt(identity: K1SemanticIdentity, envelope: K1DisplayEnvelope, painted: readonly K1PaintFragment[],
  overrides: Partial<K1ReviewReceipt> = {}): K1ReviewReceipt {
  return { identity, envelope, geometry: "80x24/body:76x16", painted,
    paintFits: true, warningFits: true, legendFits: true, ...overrides };
}
function paint(f: ReturnType<typeof fixture>, overrides: Partial<K1ReviewReceipt> = {}) {
  const section = f.a.renderK1Section(f.display, "command", "verbatim");
  const painted = fragments(section);
  f.a.recordK1Review(receipt(f.identity, f.display, painted, overrides));
  return painted;
}

describe("K1 shared envelope contract", () => {
  it("K1-API-01 implements every specified runtime API", () => {
    const a = api();
    for (const name of ["createK1Identity", "buildK1Display", "extendK1Display", "isK1DisplayFor",
      "k1OriginalRedactions", "renderK1Section", "k1ReviewedBytes", "recordK1Review", "k1GrantReady"] as const) {
      expect(typeof a[name]).toBe("function");
    }
  });
  it("K1-ID-01 uses fresh identity tokens and a private immutable snapshot", () => {
    const a = api(), callback = () => undefined, raw = { command: "echo ok", argv: ["a", "b"], callback };
    const one = a.createK1Identity(raw, "argv", "local"), two = a.createK1Identity(raw, "argv", "local");
    expect(one.authority).not.toBe(two.authority); expect(one.revision).not.toBe(two.revision);
    expect(one.raw).not.toBe(raw); expect(one.raw).toEqual(raw);
    expect((one.raw as typeof raw).callback).toBe(callback);
    expect(Object.isFrozen(one)).toBe(true); expect(Object.isFrozen((one.raw as typeof raw).argv)).toBe(true);
    expect(Object.isFrozen(raw)).toBe(false); expect(Object.isFrozen(callback)).toBe(false);
  });
  it("K1-ID-02 rejects accessors and proxies without invoking them", () => {
    const a = api(); let called = 0;
    const raw = Object.defineProperty({}, "command", { enumerable: true, get() { called++; return "x"; } });
    expect(() => a.createK1Identity(raw, "shell", "local")).toThrow();
    expect(() => a.createK1Identity(new Proxy({}, { ownKeys() { called++; return []; } }), "tool", "local")).toThrow();
    expect(called).toBe(0);
  });
  it("K1-ID-03 rejects forged pairs, envelope copies and serialized objects", () => {
    const f = fixture();
    expect(f.a.isK1DisplayFor(f.identity, f.display)).toBe(true);
    expect(f.a.isK1DisplayFor({ ...f.identity }, f.display)).toBe(false);
    expect(f.a.isK1DisplayFor(f.identity, { ...f.display })).toBe(false);
    expect(f.a.isK1DisplayFor(f.a.createK1Identity(f.raw, "shell", "local"), f.display)).toBe(false);
    expect(f.a.isK1DisplayFor(null, null)).toBe(false);
    expect(f.a.k1GrantReady({ ...f.identity }, f.display)).toBe(false);
  });
  it("K1-ID-04 semantic mutation revokes already recorded review", () => {
    const f = fixture(); paint(f); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(true);
    f.raw.command = "changed";
    expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
  });
  it("K1-SRC-01 copies and seals inputs while preserving distinct equal leaves", () => {
    const a = api(), raw = { command: "same", detail: "same" }, identity = a.createK1Identity(raw, "tool", "local");
    const data = input(raw.command);
    const display = a.buildK1Display(identity, { ...data, fields: [...data.fields,
      { fieldId: "f1", original: raw.detail, source: { kind: "original", path: ["detail"] }, role: "text" }] }, noRedactions);
    expect(display.status).toBe("complete"); expect(display.fields.map((f) => f.fieldId)).toEqual(["f0", "f1"]);
    expect(Object.isFrozen(display.sections[0]!.lines[0]!.parts)).toBe(true);
    expect(Object.isFrozen(data)).toBe(false);
  });
  it("K1-SRC-02 lost-boundary provenance cannot become authority", () => {
    const a = api(), identity = a.createK1Identity({ command: "received" }, "remote", "remote"), data = input("received");
    const display = a.buildK1Display(identity, { ...data, fields: [{ ...data.fields[0]!,
      source: { kind: "lost-boundary", receivedPath: ["command"], reason: "upstream aggregate" } }] }, noRedactions);
    expect(display.status).toBe("blocked"); expect(display.problems).toContain("lost-boundary");
    expect(a.renderK1Section(display, "command", "verbatim").text).toBe("received");
    expect(a.k1GrantReady(identity, display)).toBe(false);
  });
  it("K1-SRC-03 rejects duplicate IDs, missing parents and missing required lines", () => {
    const a = api(), data = input("abc"), identity = a.createK1Identity({ command: "abc" }, "shell", "local");
    const duplicate = a.buildK1Display(identity, { ...data, fields: [...data.fields, data.fields[0]!] }, noRedactions);
    expect(duplicate.status).toBe("blocked");
    const derived = a.buildK1Display(identity, { ...data, fields: [{ ...data.fields[0]!,
      source: { kind: "derived", operation: "slice", parents: [span("f9", 0, 3)] } }] }, noRedactions);
    expect(derived.status).toBe("blocked");
    const missing = a.buildK1Display(identity, { ...data, required: [{ requirementId: "r0", lineIds: ["lost"], spans: [] }] }, noRedactions);
    expect(missing.status).toBe("blocked"); expect(missing.problems).toContain("missing-required-change");
  });
  it("K1-SRC-04 original paths must match the semantic snapshot", () => {
    const a = api(), identity = a.createK1Identity({ command: "real" }, "shell", "local");
    expect(a.buildK1Display(identity, input("fake"), noRedactions).status).toBe("blocked");
  });
  it("K1-SRC-05 untrusted envelope inputs never run getters", () => {
    const a = api(); let called = 0;
    const data = Object.defineProperty({}, "fields", { enumerable: true, get() { called++; return []; } }) as K1DisplayInput;
    const identity = a.createK1Identity({ command: "ok" }, "shell", "local");
    expect(a.buildK1Display(identity, data, noRedactions).status).toBe("blocked");
    expect(called).toBe(0);
  });
  it("K1-MASK-01 redaction sees originals before projection and preserves hidden provenance", () => {
    const a = api(), original = "a\u001bb", data = input(original), identity = a.createK1Identity({ command: original }, "shell", "local");
    let seen = "";
    const display = a.buildK1Display(identity, data, (field) => {
      seen = field.original; return [{ start: 0, end: field.original.length, replacement: "[redacted]" }];
    });
    expect(seen).toBe(original); expect(display.hasHidden).toBe(true); expect(display.fields[0]!.hasHidden).toBe(true);
    const rendered = a.renderK1Section(display, "command", "verbatim");
    expect(rendered.text).toBe("[redacted]"); expect(rendered.spans).toHaveLength(1);
    expect(rendered.spans[0]).toMatchObject(span("f0", 0, 3));
  });
  it("K1-MASK-02 uses original key context, free-text policy and stronger forceMask", () => {
    const a = api();
    const field: K1FieldInput = { fieldId: "f0", original: "opaque value", role: "json-value",
      originalKey: "api_key", source: { kind: "original", path: ["api_key"] } };
    expect(a.k1OriginalRedactions(field)).toEqual([{ start: 0, end: 12, replacement: "[redacted]" }]);
    expect(a.k1OriginalRedactions({ ...field, original: "<placeholder>" })).toEqual([]);
    expect(a.k1OriginalRedactions({ ...field, original: "<placeholder>", forceMask: true })).toEqual([
      { start: 0, end: 13, replacement: "[redacted]" }
    ]);
    expect(a.k1OriginalRedactions({ ...field, original: "", forceMask: true })).toEqual([]);
    const url = "https://test-user:test-pass@example.invalid/path";
    expect(a.k1OriginalRedactions({ ...field, original: url, role: "text" })).toEqual([
      { start: 0, end: url.length, replacement: "https://[redacted]@example.invalid/path" }
    ]);
    expect(a.k1OriginalRedactions({ ...field, original: "api_key", role: "json-key" })).toEqual([]);
  });
  it.each([
    [{ start: 0, end: 1, replacement: "x" }],
    [{ start: 0, end: 2, replacement: "" }],
    [{ start: 0, end: 2, replacement: "x" }, { start: 1, end: 2, replacement: "y" }],
    [{ start: Number.NaN, end: 2, replacement: "x" }]
  ])("K1-MASK-03 invalid or scalar-splitting redactions block (%j)", (...edits) => {
    const a = api(), identity = a.createK1Identity({ command: "😀" }, "shell", "local");
    const display = a.buildK1Display(identity, input("😀"), () => edits);
    expect(display.status).toBe("blocked"); expect(a.k1GrantReady(identity, display)).toBe(false);
    expect(a.renderK1Section(display, "command", "verbatim").text).not.toContain("😀");
  });
  it("K1-MASK-04 a throwing policy cannot expose its original or error text", () => {
    const a = api(), identity = a.createK1Identity({ command: "private-fixture" }, "shell", "local");
    const display = a.buildK1Display(identity, input("private-fixture"), () => { throw new Error("private-fixture"); });
    expect(display.status).toBe("blocked");
    expect(a.renderK1Section(display, "command", "verbatim").text).not.toContain("private-fixture");
    expect(display.problems).toContain("invalid-redaction");
  });
  it("K1-HIDDEN-01 inherited, semantic and replacement hidden floors survive summaries", () => {
    const a = api(), identity = a.createK1Identity({ command: " safe ", unseen: "\u001b" }, "shell", "local");
    const display = a.buildK1Display(identity, input(" safe "), noRedactions);
    expect(display.hasHidden).toBe(true);
    expect(a.renderK1Section(display, "command", "preview", "single-line").hasHidden).toBe(true);
    const clean = a.createK1Identity({ command: "x" }, "shell", "local");
    expect(a.buildK1Display(clean, { ...input("x"), inheritedHidden: true }, noRedactions).hasHidden).toBe(true);
    expect(a.buildK1Display(clean, input("x"), () => [{ start: 0, end: 1, replacement: "\u001b" }]).hasHidden).toBe(true);
  });
  it.each([
    ["a\u001b", "a\\u001b"], ["\r\n\t", "\\u000d\n\t"], ["\\u001b", "\\\\u001b"],
    ["\ud800", "\\ud800"], ["\udc00", "\\udc00"], ["😀é", "😀é"],
    ["\u{e0001}", "\\udb40\\udc01"]
  ])("K1-RENDER-01 full-field projection spelling %j", (original, text) => {
    const f = fixture(original);
    expect(f.a.renderK1Section(f.display, "command", "verbatim").text).toBe(text);
  });
  it("K1-RENDER-02 cross-field surrogates never become a safe scalar", () => {
    const a = api(), raw = { command: "\ud800", detail: "\udc00" }, identity = a.createK1Identity(raw, "tool", "local");
    const data = input(raw.command);
    const display = a.buildK1Display(identity, { ...data,
      fields: [...data.fields, { fieldId: "f1", original: raw.detail, source: { kind: "original", path: ["detail"] }, role: "text" }],
      sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain", parts: [
        { kind: "field", encoding: "text", ...span("f0", 0, 1) }, { kind: "field", encoding: "text", ...span("f1", 0, 1) }
      ] }] }] }, noRedactions);
    expect(a.renderK1Section(display, "command", "verbatim").text).toBe("\\ud800\\udc00");
  });
  it("K1-RENDER-03 JSON presentation maps escaped spelling without crediting quotes", () => {
    const a = api(), original = 'a"b', data = input(original), identity = a.createK1Identity({ command: original }, "shell", "local");
    const display = a.buildK1Display(identity, { ...data, sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain",
      parts: [{ kind: "field", encoding: "json-string", ...span("f0", 0, original.length) }] }] }] }, noRedactions);
    const rendered = a.renderK1Section(display, "command", "verbatim");
    expect(rendered.text).toBe(JSON.stringify(original)); expect(rendered.spans[0]!.displayStart).toBe(1);
    expect(a.k1ReviewedBytes(display, "d0", fragments(rendered))).toEqual({ shownBytes: 3, totalBytes: 3 });
  });
  it("K1-RENDER-04 partial scalar or redaction selections cannot be reviewed", () => {
    const a = api(), original = "abcd", data = input(original), identity = a.createK1Identity({ command: original }, "shell", "local");
    const display = a.buildK1Display(identity, { ...data, sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain",
      parts: [{ kind: "field", encoding: "text", ...span("f0", 1, 3) }] }] }] },
      () => [{ start: 0, end: 4, replacement: "[redacted]" }]);
    expect(display.status).toBe("blocked");
    expect(a.renderK1Section(display, "command", "verbatim").complete).toBe(false);
    expect(a.k1GrantReady(identity, display)).toBe(false);
  });
  it("K1-RENDER-05 summary folds text whitespace but never markers and has no review credit", () => {
    const f = fixture(" \t a\n\u001b \t ");
    const rendered = f.a.renderK1Section(f.display, "command", "preview", "single-line");
    expect(rendered.text).toBe("a \\u001b"); expect(rendered.summaryOnly).toBe(true); expect(rendered.hasHidden).toBe(true);
    expect(f.a.k1ReviewedBytes(f.display, "d0", fragments(rendered)).shownBytes).toBe(0);
    f.a.recordK1Review(receipt(f.identity, f.display, fragments(rendered)));
    expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
  });
  it.each(["ASCII", "é😀", "\ud800", "a\n\tb", "\\", "\u001b"])("K1-BYTES-01 totals encode original UTF8 %j", (original) => {
    const f = fixture(original), rendered = f.a.renderK1Section(f.display, "command", "preview"), painted = fragments(rendered);
    expect(f.a.k1ReviewedBytes(f.display, "d0", painted)).toEqual({ shownBytes: Buffer.byteLength(original), totalBytes: Buffer.byteLength(original) });
    expect(f.a.k1ReviewedBytes(f.display, "d0", [...painted, ...painted])).toEqual({ shownBytes: Buffer.byteLength(original), totalBytes: Buffer.byteLength(original) });
  });
  it("K1-BYTES-02 marker fragments get zero until their complete union", () => {
    const f = fixture("\u001b"), rendered = f.a.renderK1Section(f.display, "command", "verbatim"), full = fragments(rendered)[0]!;
    const first = { ...full, atomDisplayEnd: 3 }, last = { ...full, rowId: "row-next", atomDisplayStart: 3 };
    expect(f.a.k1ReviewedBytes(f.display, "d0", [first]).shownBytes).toBe(0);
    expect(f.a.k1ReviewedBytes(f.display, "d0", [first, last]).shownBytes).toBe(1);
  });
  it("K1-BYTES-03 rejects invented totals or offsets", () => {
    const a = api(), data = input("é"), identity = a.createK1Identity({ command: "é" }, "shell", "local");
    expect(a.buildK1Display(identity, { ...data, byteDomains: [{ ...data.byteDomains[0]!, totalBytes: 99 }] }, noRedactions).status).toBe("blocked");
    expect(a.buildK1Display(identity, { ...data, byteDomains: [{ ...data.byteDomains[0]!, atoms: [
      { ...data.byteDomains[0]!.atoms[0]!, byteEnd: 1 }
    ] }] }, noRedactions).status).toBe("blocked");
  });
  it("K1-BYTES-04 argv domains remain independent without invented separators", () => {
    const a = api(), raw = { argv: ["a", "é"] }, identity = a.createK1Identity(raw, "argv", "local");
    const fields: K1FieldInput[] = raw.argv.map((original, i) => ({ fieldId: `f${i}`, original, role: "text", source: { kind: "original", path: ["argv", i] } }));
    const display = a.buildK1Display(identity, { fields,
      sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain", parts: [
        { kind: "field", encoding: "text", ...span("f0", 0, 1) }, { kind: "literal", text: " " },
        { kind: "field", encoding: "text", ...span("f1", 0, 1) }
      ] }] }], required: [{ requirementId: "r0", lineIds: ["l0"], spans: [span("f0", 0, 1), span("f1", 0, 1)] }],
      byteDomains: raw.argv.map((original, i) => ({ ...domain(original, `f${i}`, `d${i}`, ["argv", i]), kind: "argv-element-utf8" })),
      inheritedHidden: false, problems: [] }, noRedactions);
    const rendered = a.renderK1Section(display, "command", "verbatim"), painted = fragments(rendered);
    expect(rendered.text).toBe("a é");
    expect(a.k1ReviewedBytes(display, "d0", painted)).toEqual({ shownBytes: 1, totalBytes: 1 });
    expect(a.k1ReviewedBytes(display, "d1", painted)).toEqual({ shownBytes: 2, totalBytes: 2 });
  });
  it("K1-REVIEW-01 requires real mapped coverage; empty receipts are not proof", () => {
    const f = fixture(); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
    f.a.recordK1Review(receipt(f.identity, f.display, [])); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
    paint(f); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(true);
  });
  it.each(["paintFits", "warningFits", "legendFits"] as const)("K1-REVIEW-02 failed %s revokes coverage", (key) => {
    const f = fixture(); paint(f); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(true);
    paint(f, { [key]: false }); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
  });
  it("K1-REVIEW-03 unknown geometry denies and resize discards old coverage", () => {
    const f = fixture(); const painted = paint(f);
    f.a.recordK1Review(receipt(f.identity, f.display, [], { geometry: "100x40/body:96x30" }));
    expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
    f.a.recordK1Review(receipt(f.identity, f.display, painted, { geometry: "" }));
    expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
  });
  it("K1-REVIEW-04 forged map/source, foreign envelope and JSON copies give no credit", () => {
    const f = fixture("ok"), rendered = f.a.renderK1Section(f.display, "command", "verbatim"), painted = fragments(rendered);
    const fake = painted.map((fragment) => ({ ...fragment, atomId: "invented" }));
    expect(f.a.k1ReviewedBytes(f.display, "d0", fake).shownBytes).toBe(0);
    f.a.recordK1Review(receipt(f.identity, f.display, fake)); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
    const other = fixture("ok"); other.a.renderK1Section(other.display, "command", "verbatim");
    expect(other.a.k1ReviewedBytes(other.display, "d0", painted).shownBytes).toBe(0);
    expect(f.a.k1ReviewedBytes(f.display, "d0", JSON.parse(JSON.stringify(painted)) as K1PaintFragment[]).shownBytes).toBe(0);
  });
  it("K1-REVIEW-05 repeated equal rows need occurrence-specific coverage", () => {
    const a = api(), data = input("ok"), identity = a.createK1Identity({ command: "ok" }, "shell", "local");
    const display = a.buildK1Display(identity, { ...data,
      sections: [{ slot: "command", lines: [data.sections[0]!.lines[0]!, { ...data.sections[0]!.lines[0]!, lineId: "l1" }] }],
      required: [{ requirementId: "r0", lineIds: ["l0", "l1"], spans: [span("f0", 0, 2)] }] }, noRedactions);
    const painted = fragments(a.renderK1Section(display, "command", "verbatim"));
    a.recordK1Review(receipt(identity, display, painted.filter((f) => f.lineId === "l0")));
    expect(a.k1GrantReady(identity, display)).toBe(false);
    a.recordK1Review(receipt(identity, display, painted.filter((f) => f.lineId === "l1")));
    expect(a.k1GrantReady(identity, display)).toBe(true);
  });
  it.each(["\u001b", "\\"])("K1-REVIEW-06 pending legend blocks %j despite asserted fit", (original) => {
    const f = fixture(original); paint(f); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
  });
  it("K1-EXTEND-01 extension remaps collisions and resets receipt authority", () => {
    const a = api(), raw = { command: "ok", origin: "background" }, identity = a.createK1Identity(raw, "shell", "local");
    const base = a.buildK1Display(identity, input("ok"), noRedactions);
    a.recordK1Review(receipt(identity, base, fragments(a.renderK1Section(base, "command", "verbatim"))));
    const next = a.createK1Identity(raw, "shell", "background"), extra = input(raw.origin);
    const addition: K1DisplayInput = { ...extra, inheritedHidden: true,
      fields: [{ ...extra.fields[0]!, source: { kind: "original", path: ["origin"] } }],
      sections: [{ ...extra.sections[0]!, slot: "origin" }], byteDomains: [] };
    const display = a.extendK1Display(next, identity, base, addition, noRedactions);
    expect(display.status).toBe("complete"); expect(display.fields).toHaveLength(2);
    expect(new Set(display.fields.map((f) => f.fieldId)).size).toBe(2);
    expect(new Set(display.sections.flatMap((s) => s.lines.map((l) => l.lineId))).size).toBe(2);
    expect(display.required).toHaveLength(2); expect(display.hasHidden).toBe(true);
    expect(a.isK1DisplayFor(next, display)).toBe(true); expect(a.k1GrantReady(next, display)).toBe(false);
    expect(a.k1GrantReady(identity, base)).toBe(false);
  });
  it("K1-EXTEND-02 invalid base and remote authority cannot be upgraded", () => {
    const f = fixture(), next = f.a.createK1Identity(f.raw, "shell", "local");
    expect(f.a.extendK1Display(next, f.identity, { ...f.display }, input("echo ok"), noRedactions).status).toBe("blocked");
    const remote = f.a.createK1Identity(f.raw, "remote", "remote"), base = f.a.buildK1Display(remote, input("echo ok"), noRedactions);
    const display = f.a.extendK1Display(next, remote, base, { fields: [], sections: [], required: [], byteDomains: [], inheritedHidden: false, problems: [] }, noRedactions);
    expect(display.status).toBe("blocked"); expect(f.a.k1GrantReady(next, display)).toBe(false);
  });
  it("K1-SRC-06 vacuous requirements never become review authority", () => {
    const a = api(), identity = a.createK1Identity({ command: "ok" }, "shell", "local");
    const display = a.buildK1Display(identity, { ...input("ok"),
      required: [{ requirementId: "r0", lineIds: [], spans: [] }] }, noRedactions);
    expect(display.status).toBe("blocked");
    a.recordK1Review(receipt(identity, display, [])); expect(a.k1GrantReady(identity, display)).toBe(false);
  });
  it("K1-MASK-05 a masked parent cannot reappear through an unmasked derived alias", () => {
    const a = api(), raw = { command: "private-fixture" }, identity = a.createK1Identity(raw, "shell", "local");
    const data = input(raw.command), display = a.buildK1Display(identity, { ...data,
      fields: [...data.fields, { fieldId: "f1", original: raw.command, role: "text",
        source: { kind: "derived", operation: "slice", parents: [span("f0", 0, raw.command.length)] } }],
      sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain", parts: [
        { kind: "field", encoding: "text", ...span("f1", 0, raw.command.length) }
      ] }] }]
    }, (field) => field.fieldId === "f0" ? [{ start: 0, end: raw.command.length, replacement: "[redacted]" }] : []);
    expect(display.status).toBe("blocked");
    expect(a.renderK1Section(display, "command", "verbatim").text).not.toContain(raw.command);
  });

  it("K1-SRC-07 derived joins cannot manufacture surrogate pairing across leaves", () => {
    const a = api(), raw = { command: "\ud800", detail: "\udc00" }, identity = a.createK1Identity(raw, "tool", "local");
    const data = input(raw.command), display = a.buildK1Display(identity, { ...data,
      fields: [...data.fields,
        { fieldId: "f1", original: raw.detail, source: { kind: "original", path: ["detail"] }, role: "text" },
        { fieldId: "f2", original: raw.command + raw.detail, role: "text", source: { kind: "derived", operation: "join",
          parents: [span("f0", 0, 1), span("f1", 0, 1)] } }],
      sections: [{ slot: "command", lines: [{ lineId: "l0", tone: "plain", parts: [
        { kind: "field", encoding: "text", ...span("f2", 0, 2) }
      ] }] }]
    }, noRedactions);
    expect(display.status).toBe("blocked"); expect(display.problems).toContain("unsupported-transform");
    expect(display.hasHidden).toBe(true);
    expect(a.renderK1Section(display, "command", "verbatim").text).not.toContain(raw.command + raw.detail);
  });
  it("K1-REVIEW-07 an old receipt object cannot restore pre-resize review", () => {
    const f = fixture(), painted = fragments(f.a.renderK1Section(f.display, "command", "verbatim"));
    const old = receipt(f.identity, f.display, painted);
    f.a.recordK1Review(old); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(true);
    f.a.recordK1Review(receipt(f.identity, f.display, [], { geometry: "100x40/body:96x30" }));
    f.a.recordK1Review(old); expect(f.a.k1GrantReady(f.identity, f.display)).toBe(false);
  });

});
