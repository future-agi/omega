import { describe, expect, it } from "vitest";
import { applyFileEdits, applyFileEditsForReview } from "./file-edit-apply.js";
import type { FileEditOutcome } from "./file-edit-apply.js";

/**
 * Ported to this tree's matcher tiers (exact, trailing-whitespace, indentation, unicode-punctuation): it has no
 * normalized-substring tier, and a replacement span takes one line ending without carrying unchanged trailing bytes.
 * R01-R11 predict baseline failures; controls predict baseline passes.
 * Synthetic in-memory vectors; only base-existing exports are imported.
 * Recovery is bounded textual proof, not proof of caller intent or language semantics.
 */
function success(outcome: FileEditOutcome): Extract<FileEditOutcome, { ok: true }> {
  if (!outcome.ok) throw new Error(`expected success, got: ${outcome.error}`);
  return outcome;
}

function failure(outcome: FileEditOutcome): Extract<FileEditOutcome, { ok: false }> {
  expect(outcome.ok).toBe(false);
  expect(outcome).not.toHaveProperty("updated");
  expect(outcome).not.toHaveProperty("applied");
  if (outcome.ok) throw new Error("expected failure");
  return outcome;
}

const source = 'say("old");';
const drifted = String.raw`say(\"old\");`;
const replacement = 'say("new");';

// String.raw keeps each backslash in these fixtures, including the hexadecimal-escape text.
const escapedReplacements = [
  String.raw`say(\"new\");`,
  String.raw`say("\n");`,
  String.raw`say("\t");`,
  String.raw`say("\x41");`,
  String.raw`say("\\");`,
  String.raw`const re = /\d+/;`
];

describe("rank 23: constrained quote-escape recovery (predicted RED)", () => {
  it("R01: recovers one uniformly quote-escaped anchor and discloses the tier", () => {
    const result = success(applyFileEdits(source + "\n", [{ oldString: drifted, newString: replacement }]));
    expect(result.updated).toBe(replacement + "\n");
    expect(result.applied).toEqual([{ index: 0, replacements: 1, strictness: "quote-escape", lines: [1] }]);
  });

  it("R02: changes only the uniquely proved inline span after a Unicode prefix", () => {
    const raw = 'prefix \u{1F680} "old" suffix\n';
    const result = success(applyFileEdits(raw, [{ oldString: String.raw`\"old\"`, newString: '"new"' }]));
    expect(result.updated).toBe('prefix \u{1F680} "new" suffix\n');
    expect(result.applied[0]?.strictness).toBe("quote-escape");
  });

  it("R03: preserves BOM, CRLF replacement mapping and untouched LF suffix", () => {
    const raw = '﻿say("one");\r\nsay("two");\r\ntail\n';
    const oldString = String.raw`say(\"one\");` + "\n" + String.raw`say(\"two\");`;
    const newString = 'say("ONE");\nsay("TWO");';
    const result = success(applyFileEdits(raw, [{ oldString, newString }]));
    expect(result.updated).toBe('﻿say("ONE");\r\nsay("TWO");\r\ntail\n');
    expect(result.applied[0]).toMatchObject({ strictness: "quote-escape", lines: [1] });
  });

  it("R04: composes a recovered edit with a disjoint exact edit on the original", () => {
    const raw = source + "\nkeep\nend\n";
    const result = success(applyFileEdits(raw, [
      { oldString: drifted, newString: replacement },
      { oldString: "end", newString: "END" }
    ]));
    expect(result.updated).toBe(replacement + "\nkeep\nEND\n");
    expect(result.applied.map((edit) => [edit.strictness, edit.lines])).toEqual([
      ["quote-escape", [1]], ["exact", [3]]
    ]);
  });

  it("R05: a recovered span still reaches the overlap guard", () => {
    const result = failure(applyFileEdits(source + "\n", [
      { oldString: drifted, newString: replacement },
      { oldString: '"old"', newString: '"other"' }
    ]));
    expect(result.editIndex).toBe(1);
    expect(result.error).toContain("overlap");
  });

  it("R06: a later missing hunk rejects the whole recovered batch", () => {
    const result = failure(applyFileEdits(source + "\n", [
      { oldString: drifted, newString: replacement },
      { oldString: "absent", newString: "present" }
    ]));
    expect(result.editIndex).toBe(1);
    expect(result.error).toContain("oldString not found");
  });

  it("R07: review reports the repaired tier and maps original/replacement input spans", () => {
    const raw = '﻿prefix\r\n' + source + "\r\ntail\n";
    const edits = [{ oldString: drifted, newString: replacement }];
    const review = applyFileEditsForReview(raw, edits);
    expect(review.outcome).toEqual(applyFileEdits(raw, edits));
    expect(success(review.outcome).updated).toBe('﻿prefix\r\n' + replacement + "\r\ntail\n");
    expect(review.display.status).toBe("complete");
    expect(review.replacements).toHaveLength(1);
    const span = review.replacements[0]!;
    expect(span.strictness).toBe("quote-escape");
    expect(JSON.parse(JSON.stringify(review))).toEqual(review);
    expect(span.before.fieldId).toBe("f1");
    expect(raw.slice(span.before.start, span.before.end)).toBe(source);
    expect(span.input).toEqual({ fieldId: "f4", start: 0, end: replacement.length });
    expect(success(review.outcome).updated.slice(span.after.start, span.after.end)).toBe(replacement);
    if (review.display.status === "unavailable") throw new Error("expected review sources");
    expect(review.display.document.sources).toContainEqual({ fieldId: "f3", original: drifted, role: "edit-old" });
  });

  it("R08: permits an empty literal replacement without decoding anything", () => {
    const result = success(applyFileEdits('head "old" tail\n', [{ oldString: String.raw`\"old\"`, newString: "" }]));
    expect(result.updated).toBe("head  tail\n");
    expect(result.applied[0]?.strictness).toBe("quote-escape");
  });

  it("R09: accepts more than one consistently escaped quote pair", () => {
    const result = success(applyFileEdits('pair("one", "two");\n', [{
      oldString: String.raw`pair(\"one\", \"two\");`, newString: 'pair("ONE", "TWO");'
    }]));
    expect(result.updated).toBe('pair("ONE", "TWO");\n');
    expect(result.applied[0]?.strictness).toBe("quote-escape");
  });
});

describe("rank 23: base preservation integration (predicted RED)", () => {
  it("R10: keeps BOM and context outside a recovered span and applies this tree's span ending", () => {
    const raw = '﻿head\rsay("old");\r\nkeep();\nsay("tail");\rtail\n';
    const oldString = drifted + '\nkeep();\n' + String.raw`say(\"tail\");`;
    const newString = replacement + '\nkeep();\nsay("tail");';
    const edits = [{ oldString, newString }];
    const result = success(applyFileEdits(raw, edits));
    // Like every tier here, the replacement takes the span's first line ending; bytes outside the span are kept.
    expect(result.updated).toBe('﻿head\rsay("new");\r\nkeep();\r\nsay("tail");\rtail\n');
    expect(result.applied[0]).toMatchObject({ strictness: "quote-escape", lines: [2] });
    const review = applyFileEditsForReview(raw, edits);
    expect(review.outcome).toEqual(result);
    expect(review.display.status).toBe("complete");
    expect(review.replacements[0]?.strictness).toBe("quote-escape");
  });

  it("R11: replaceAll accepts exactly one repaired candidate", () => {
    const result = success(applyFileEdits(source + "\n", [{ oldString: drifted, newString: replacement, replaceAll: true }]));
    expect(result.updated).toBe(replacement + "\n");
    expect(result.applied).toEqual([{ index: 0, replacements: 1, strictness: "quote-escape", lines: [1] }]);
  });
});

describe("rank 23: literal priority and fail-closed controls (predicted base GREEN)", () => {
  it("C01: a later literal escaped anchor wins over an earlier repaired candidate", () => {
    const newString = String.raw`say(\"new\");`;
    const result = success(applyFileEdits(source + "\n" + drifted + "\n", [{ oldString: drifted, newString }]));
    expect(result.updated).toBe(source + "\n" + newString + "\n");
    expect(result.applied[0]).toMatchObject({ strictness: "exact", lines: [2] });
  });

  it("C02: ambiguous literal matches cannot be rescued by one decoded candidate", () => {
    const result = failure(applyFileEdits(source + "\n" + drifted + "\n" + drifted + "\n", [
      { oldString: drifted, newString: replacement }
    ]));
    expect(result.error).toContain("matches 2 times");
  });

  it("C03: replaceAll retains exact escaped-source semantics", () => {
    const result = success(applyFileEdits(source + "\n" + drifted + "\n" + drifted + "\n", [
      { oldString: drifted, newString: replacement, replaceAll: true }
    ]));
    expect(result.updated).toBe(source + "\n" + replacement + "\n" + replacement + "\n");
    expect(result.applied[0]).toMatchObject({ strictness: "exact", replacements: 2 });
  });

  it("C04: existing whitespace matching of literal escapes takes precedence", () => {
    const oldString = drifted + "\n";
    const newString = String.raw`say(\"new\");` + "\n";
    const result = success(applyFileEdits(source + "\n" + drifted + "  \n", [{ oldString, newString }]));
    expect(result.updated).toBe(source + "\n" + newString);
    expect(result.applied[0]).toMatchObject({ strictness: "trailing-whitespace", lines: [2] });
  });

  it.each([false, true])("C05: duplicate repaired candidates reject even with replaceAll=%s", (replaceAll) => {
    failure(applyFileEdits(source + "\n" + source + "\n", [{ oldString: drifted, newString: replacement, replaceAll }]));
  });

  it("C06: overlapping repaired occurrences are also ambiguous", () => {
    failure(applyFileEdits('"a"a"a"a"a"', [{ oldString: String.raw`\"a\"a\"a\"`, newString: "changed", replaceAll: true }]));
  });

  it("C07: mixed bare and escaped quote pairs are not reinterpreted", () => {
    failure(applyFileEdits('pair("one", "two");\n', [{ oldString: String.raw`pair(\"one\", "two");`, newString: "changed" }]));
  });

  it.each([
    [source, String.raw`say(\\"old\\");`],
    ['say("a\nb");', String.raw`say(\"a\nb\");`],
    ['say("a\tb");', String.raw`say(\"a\tb\");`],
    [source, String.raw`say(\"\x6fld\");`],
    ["say('old');", String.raw`say(\'old\');`],
    [String.raw`const re = /"x"\d+/;`, String.raw`const re = /\"x\"\d+/;`]
  ])("C08[%#]: unsupported anchor escapes stay rejected", (raw, oldString) => {
    // Fixture preconditions prevent an ordinary exact anchor from posing as a rejection.
    expect(oldString).not.toBe(raw);
    expect(oldString).toContain("\\");
    failure(applyFileEdits(raw!, [{ oldString: oldString!, newString: "changed" }]));
  });

  it.each(escapedReplacements)("C09[%#]: recovery refuses a backslash-bearing replacement", (newString) => {
    expect(newString).toContain("\\");
    failure(applyFileEdits(source + "\n", [{ oldString: drifted, newString }]));
  });

  it.each(escapedReplacements)("C10[%#]: exact matching still preserves replacement backslashes", (newString) => {
    expect(newString).toContain("\\");
    const result = success(applyFileEdits(source + "\n", [{ oldString: source, newString }]));
    expect(result.updated).toBe(newString + "\n");
    expect(result.applied[0]?.strictness).toBe("exact");
  });

  it("C11: repaired oldString equal to literal newString is not false progress", () => {
    failure(applyFileEdits(source + "\n", [{ oldString: drifted, newString: source }]));
  });

  it("C12: a candidate immediately preceded by a literal backslash is not repaired", () => {
    failure(applyFileEdits(String.raw`prefix \"old" tail` + "\n", [{ oldString: String.raw`\"old\"`, newString: '"new"' }]));
  });

  it.each([
    ['say("old);', String.raw`say(\"old);`],
    ['  say("old");\n  done();', drifted + "\ndone();"],
    ['say(“old”);', drifted],
    [String.raw`const re = /\d+/;`, String.raw`const re = /\\d+/;`]
  ])("C13[%#]: odd quotes, tier composition and general unescaping remain unsupported", (raw, oldString) => {
    failure(applyFileEdits(raw!, [{ oldString: oldString!, newString: "changed" }]));
  });

  it("C14: existing empty and identical argument guards remain in place", () => {
    expect(failure(applyFileEdits(source, [{ oldString: "", newString: replacement }])).error).toContain("empty");
    expect(failure(applyFileEdits(drifted, [{ oldString: drifted, newString: drifted }])).error).toContain("identical");
  });

  it.each(["\0", "\uD800"])("C15[%#]: invalid text still rejects before matching", (invalid) => {
    failure(applyFileEdits(source + invalid, [{ oldString: drifted, newString: replacement }]));
    failure(applyFileEdits(source, [{ oldString: drifted, newString: replacement + invalid }]));
  });

  it.each([false, true])("C19: zero repaired candidates stay refused with replaceAll=%s", (replaceAll) => {
    const result = failure(applyFileEdits('say("different");\n', [{ oldString: drifted, newString: replacement, replaceAll }]));
    expect(result.error).toContain("oldString not found");
    expect(result.editIndex).toBe(0);
  });

  it("C16: failed review exposes no planned replacement spans or final candidate", () => {
    const review = applyFileEditsForReview(source + "\n" + source + "\n", [{ oldString: drifted, newString: replacement }]);
    failure(review.outcome);
    expect(review.replacements).toEqual([]);
  });
});
