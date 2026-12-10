// Writer: NOT_RUN. Regression assertions use the existing entry point so RC1 reaches the defect.
import { describe, expect, it } from "vitest";
import { applyFileEdits } from "./file-edit-apply.js";

// Adapted from dx5-file-edits.test.ts; cwd and matcher-ambiguity cases are separate concerns.
describe("byte-safe edit text admission and raw offsets", () => {
  it("preserves BOM and every untouched mixed ending", () => {
    const raw = "﻿a\r\nb\nc\rd\r\n";
    expect(applyFileEdits(raw, [{ oldString: "b", newString: "B" }])).toMatchObject({
      ok: true, updated: "﻿a\r\nB\nc\rd\r\n"
    });
  });

  it("maps multiple edits after multibyte text to the original spans", () => {
    const raw = "﻿🦊\r\nalpha\nbeta\rgamma\r\nend";
    expect(applyFileEdits(raw, [
      { oldString: "alpha", newString: "ALPHA\nextra" },
      { oldString: "gamma", newString: "Γ" }
    ])).toMatchObject({ ok: true, updated: "﻿🦊\r\nALPHA\nextra\nbeta\rΓ\r\nend" });
  });

  it("accepts LF patterns in CR-only files without changing untouched terminators", () => {
    expect(applyFileEdits("keep\ralpha\rbeta\rtail", [
      { oldString: "alpha\nbeta", newString: "A\nB" }
    ])).toMatchObject({ ok: true, updated: "keep\rA\rB\rtail" });
  });

  it("deletes only the chosen span, not surrounding line-ending bytes", () => {
    expect(applyFileEdits("a\r\nb\nc\nd\r\n", [
      { oldString: "b\n", newString: "" }
    ])).toMatchObject({ ok: true, updated: "a\r\nc\nd\r\n" });
  });

  it("preserves unrelated endings when existing indentation fallback matches", () => {
    expect(applyFileEdits("prefix\r\n  a  \n  b\nsuffix\r\n", [
      { oldString: "a\nb", newString: "A\nB" }
    ])).toMatchObject({
      ok: true, updated: "prefix\r\n  A\n  B\nsuffix\r\n", applied: [{ strictness: "indentation" }]
    });
  });

  it.each(["\ud800", "\udc00", "x\ud800y", "x\0y"])("refuses unsafe replacement %j", (newString) => {
    expect(applyFileEdits("a\n", [{ oldString: "a", newString }])).toMatchObject({
      ok: false, error: expect.any(String)
    });
  });

  it("refuses a pattern that would split a surrogate pair", () => {
    expect(applyFileEdits("😀", [{ oldString: "\ud83d", newString: "x" }])).toMatchObject({
      ok: false, error: expect.any(String)
    });
  });

  it.each(["a\ud800", `${"p".repeat(8_001)}a\0`])("refuses unsafe original text beyond a prefix sniff", (raw) => {
    expect(applyFileEdits(raw, [{ oldString: "a", newString: "A" }])).toMatchObject({
      ok: false, error: expect.any(String)
    });
  });

  it("refuses a normalized no-op instead of claiming a changed file", () => {
    expect(applyFileEdits("a\r\n", [{ oldString: "a\r\n", newString: "a\n" }])).toMatchObject({
      ok: false, error: expect.stringContaining("identical")
    });
  });

  // RC1 loops synchronously on the BOM-only pattern. This is a GREEN-only safety control,
  // not a claimed red. The orchestrator must set FW31_PHASE=GREEN for candidate qualification.
  it.skipIf(process.env.FW31_PHASE !== "GREEN")("refuses a BOM-only normalized pattern without hanging", () => {
    expect(applyFileEdits("a\n", [{ oldString: "﻿", newString: "x" }])).toMatchObject({
      ok: false, error: expect.stringContaining("empty")
    });
  });

  it("compatibility: preserves valid Unicode scalars and a literal replacement character", () => {
    expect(applyFileEdits("﻿é😀�\r\na\r\n", [{ oldString: "a", newString: "Ω" }])).toMatchObject({
      ok: true, updated: "﻿é😀�\r\nΩ\r\n"
    });
  });
});

// R2: a CR and LF from independent spans must remain two logical newlines.
describe("byte-safe splice boundaries", () => {
  it("compatibility: keeps the blank line after a CR-ending replacement", () => {
    const outcome = applyFileEdits("head\rbody\n", [{ oldString: "head\rbody", newString: "changed\n" }]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.updated.replace(/\r\n|\r/gu, "\n")).toBe("changed\n\n");
    expect(outcome.updated.endsWith("\n\n")).toBe(true);
  });

  it("preserves an untouched CR before a replacement's leading newline", () => {
    expect(applyFileEdits("keep\rbody\n", [{ oldString: "body", newString: "\nchanged" }])).toMatchObject({
      ok: true, updated: "keep\r\r\nchanged\n"
    });
  });

  it.each([false, true])("keeps adjacent replacement newlines with reverse order %s", (reverse) => {
    const edits = [
      { oldString: "head\rmiddle", newString: "changed\n" },
      { oldString: "left\nright", newString: "\nlast" }
    ];
    const outcome = applyFileEdits("head\rmiddleleft\nright", reverse ? edits.reverse() : edits);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.updated.replace(/\r\n|\r/gu, "\n")).toBe("changed\n\nlast");
  });

  it("keeps replaceAll boundaries independent of untouched LF suffixes", () => {
    const outcome = applyFileEdits("head\rbody\nhead\rbody\n", [
      { oldString: "head\rbody", newString: "changed\n", replaceAll: true }
    ]);
    expect(outcome).toMatchObject({ ok: true, applied: [{ replacements: 2 }] });
    if (outcome.ok) expect(outcome.updated.replace(/\r\n|\r/gu, "\n")).toBe("changed\n\nchanged\n\n");
  });

  it("retains editable boundary ownership across an empty replacement", () => {
    const outcome = applyFileEdits("head\rmiddleDELETEleft\nright", [
      { oldString: "head\rmiddle", newString: "changed\n" },
      { oldString: "DELETE", newString: "" },
      { oldString: "left\nright", newString: "\nlast" }
    ]);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.updated.replace(/\r\n|\r/gu, "\n")).toBe("changed\n\nlast");
  });

  it("refuses a deletion that would merge two untouched terminators", () => {
    expect(applyFileEdits("head\rremove\nend", [{ oldString: "remove", newString: "" }])).toMatchObject({
      ok: false, editIndex: 0, error: expect.stringContaining("splice boundary")
    });
  });

  it("allows an explicit edit of both terminators instead of changing untouched bytes", () => {
    const outcome = applyFileEdits("head\rremove\nend", [{ oldString: "\rremove\n", newString: "\n" }]);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.updated.replace(/\r\n|\r/gu, "\n")).toBe("head\nend");
  });
});

// Controls from dx5-replace-all-review.test.ts. These pass on RC1; they are not red claims.
describe("byte-safe edits retain replaceAll compatibility", () => {
  it.each([
    ["repeated letters", "aaaa", "aa", "b", "bb"],
    ["repeated newlines", "start\n\n\n\nend\n", "\n\n", "\n", "start\n\nend\n"]
  ] as const)("keeps left-to-right disjoint %s replacements", (_label, raw, oldString, newString, updated) => {
    expect(applyFileEdits(raw, [{ oldString, newString, replaceAll: true }])).toMatchObject({
      ok: true, updated, applied: [{ index: 0, replacements: 2, strictness: "exact" }]
    });
  });

  it("still refuses cross-edit overlaps atomically, including replaceAll", () => {
    const edits = [
      { oldString: "aa", newString: "b", replaceAll: true },
      { oldString: "aaa", newString: "c", replaceAll: true }
    ];
    expect(applyFileEdits("aaaa", edits)).toMatchObject({
      ok: false, error: expect.stringMatching(/edit 1 and edit 2 overlap/u)
    });
  });
});
