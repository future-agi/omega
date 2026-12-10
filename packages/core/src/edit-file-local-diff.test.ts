// DRAFT / NOT_RUN. Intended placement: packages/core/src/edit-file-local-diff.test.ts.
// RED R1-R7: current large-file edit succeeds but omits evidence.diff.
// RED R8: current planner does not expose the optional raw editRanges metadata.
// Controls C1-C10: retain small-file output, refusal/budget guards, and atomic edits.
// Gap: internal OSS harness study OSS-STUDY-PASS2-SUCCESS-r1.json:124-133.
// Existing mock convention: packages/core/src/baseline-bash-tools-byte-safe.test.ts:35-48.
// Existing fallback/renderer: packages/core/src/unified-diff.ts:61-109.
// All tests are deterministic in-memory calls; no filesystem, subprocess, network, or model calls.
import { describe, expect, it } from "vitest";
import { createCoreAgentToolkit } from "./baseline-bash-tools.js";
import { applyFileEdits, type FileEditRequest } from "./file-edit-apply.js";
import { structuredUnifiedDiff, unifiedDiff, type UnifiedDiffOptions } from "./unified-diff.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

type EditRange = readonly [number, number, number, number];
// An intersection lets these tests compile against the unpatched API: missing metadata fails an assertion, not an import.
type LocalOptions = UnifiedDiffOptions & { readonly editRanges: readonly EditRange[] };
const rows = (length = 1_200) => Array.from({ length }, (_, i) => `row-${String(i + 1).padStart(4, "0")}`);
const text = (lines: readonly string[]) => `${lines.join("\n")}\n`;
const headers = (patch: string) => patch.split("\n").filter((line) => line.startsWith("@@"));

function fixture(before: string) {
  const writes: string[] = [];
  const context = { sandbox: {
    mode: "docker",
    readFile: async () => before,
    writeFile: async (_path: string, after: string) => { writes.push(after); }
  } } as unknown as ToolExecutionContext;
  const tool = createCoreAgentToolkit({ permissionEnforcement: false, allowNetwork: false })
    .find((candidate) => candidate.name === "edit_file")!;
  return {
    writes,
    run: async (edits: readonly FileEditRequest[]) => await tool.execute({ path: "/app/large.txt", edits } as unknown as JsonObject, context) as JsonObject
  };
}

function requiredDiff(result: JsonObject): string {
  const evidence = result.evidence as JsonObject | undefined;
  expect(evidence?.diff, "large surgical edits must return review evidence").toBeTypeOf("string");
  const patch = evidence?.diff as string;
  expect(patch.length).toBeGreaterThan(0);
  return patch;
}

// Independent strict LF patch consumer. It checks BOTH global coordinates, exact context/deletion
// bytes, and declared hunk lengths. Final equality detects omitted changed regions, including repeats.
// It intentionally does not claim git-apply validation or support no-newline-marker/CRLF patches.
function applyStrictLf(before: string, patch: string): string {
  expect(before.endsWith("\n")).toBe(true);
  expect(patch).not.toBe("");
  const source = before.slice(0, -1).split("\n");
  const result: string[] = [];
  const lines = patch.split("\n");
  expect(lines[0]).toMatch(/^diff --git /u);
  expect(lines[1]).toMatch(/^--- /u);
  expect(lines[2]).toMatch(/^\+\+\+ /u);
  let cursor = 0;
  let index = 3;
  while (index < lines.length) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/u.exec(lines[index++]!);
    expect(header, "every hunk must have an exact numeric header").not.toBeNull();
    if (header === null) throw new Error("invalid hunk header");
    const [oldStart, oldCount, newStart, newCount] = header.slice(1).map(Number) as [number, number, number, number];
    const at = oldCount === 0 ? oldStart : oldStart - 1;
    expect(at).toBeGreaterThanOrEqual(cursor);
    expect(at).toBeLessThanOrEqual(source.length);
    result.push(...source.slice(cursor, at));
    cursor = at;
    expect(newCount === 0 ? newStart : newStart - 1).toBe(result.length);
    let usedOld = 0;
    let usedNew = 0;
    while (index < lines.length && !lines[index]!.startsWith("@@")) {
      const row = lines[index++]!;
      const kind = row[0];
      expect([" ", "+", "-"]).toContain(kind);
      if (kind !== "+") {
        expect(row.slice(1), "context and deleted bytes must match at their stated position").toBe(source[cursor++]);
        usedOld++;
      }
      if (kind !== "-") {
        result.push(row.slice(1));
        usedNew++;
      }
    }
    expect([usedOld, usedNew]).toEqual([oldCount, newCount]);
  }
  result.push(...source.slice(cursor));
  return text(result);
}

async function edited(before: string, edits: readonly FileEditRequest[], expected: string) {
  const f = fixture(before);
  const result = await f.run(edits);
  expect(result.ok).toBe(true);
  expect(f.writes).toEqual([expected]);
  return { result, patch: requiredDiff(result) };
}

describe("rank 13: bounded planner-local diff evidence", () => {
  it("R1 RED: two distant edits in 1,200 lines retain global coordinates after an insertion", async () => {
    const before = text(rows());
    const after = before.replace("row-0100", "changed-0100\ninserted").replace("row-1000", "changed-1000");
    // Reverse request order: the planner, not the request array, owns splice order.
    const { patch } = await edited(before, [
      { oldString: "row-1000", newString: "changed-1000" },
      { oldString: "row-0100", newString: "changed-0100\ninserted" }
    ], after);
    expect(headers(patch)).toEqual(["@@ -97,7 +97,8 @@", "@@ -997,7 +998,7 @@"]);
    expect(patch.split("\n").length).toBeLessThan(30);
    expect(applyStrictLf(before, patch)).toBe(after);
  });

  it("R2 RED: repeated equal lines cannot hide either replaceAll region", async () => {
    const before = text(rows().map((_, i) => i === 99 || i === 999 ? "needle" : "same"));
    const after = before.replaceAll("needle", "changed");
    const { patch } = await edited(before, [{ oldString: "needle", newString: "changed", replaceAll: true }], after);
    expect(headers(patch)).toEqual(["@@ -97,7 +97,7 @@", "@@ -997,7 +997,7 @@"]);
    expect(patch.split("\n").filter((line) => line === "+changed")).toHaveLength(2);
    expect(applyStrictLf(before, patch)).toBe(after);
  });

  it("R3 RED: two replacements on one line merge their whole-line windows", async () => {
    const before = text(rows()).replace("row-0600", "alpha beta");
    const after = before.replace("alpha beta", "ALPHA BETA");
    const { patch } = await edited(before, [
      { oldString: "beta", newString: "BETA" }, { oldString: "alpha", newString: "ALPHA" }
    ], after);
    expect(headers(patch)).toEqual(["@@ -597,7 +597,7 @@"]);
    expect(patch).toContain("-alpha beta\n+ALPHA BETA");
    expect(applyStrictLf(before, patch)).toBe(after);
  });

  it("R4 RED: nearby changes merge overlapping context without duplicate context rows", async () => {
    const before = text(rows());
    const after = before.replace("row-0600", "LEFT").replace("row-0604", "RIGHT");
    const { patch } = await edited(before, [
      { oldString: "row-0600", newString: "LEFT" }, { oldString: "row-0604", newString: "RIGHT" }
    ], after);
    expect(headers(patch)).toHaveLength(1);
    expect(applyStrictLf(before, patch)).toBe(after);
  });

  it("R5 RED: a newline deletion and both file edges preserve exact output", async () => {
    const before = text(rows());
    const after = before.replace("row-0001\n", "").replace("row-0600\n", "").replace("row-1200", "tail");
    const { patch } = await edited(before, [
      { oldString: "row-0001\n", newString: "" },
      { oldString: "row-0600\n", newString: "" },
      { oldString: "row-1200", newString: "tail" }
    ], after);
    expect(applyStrictLf(before, patch)).toBe(after);
  });

  it("R6 RED: two adjacent deletions followed by replacement preserve an empty after span", async () => {
    const before = text(rows());
    const after = before.replace("row-0600\nrow-0601\nrow-0602", "JOINED");
    const { patch } = await edited(before, [
      { oldString: "row-0600\n", newString: "" },
      { oldString: "row-0601\n", newString: "" },
      { oldString: "row-0602", newString: "JOINED" }
    ], after);
    expect(headers(patch)).toHaveLength(1);
    expect(applyStrictLf(before, patch)).toBe(after);
  });

  it("R7 RED: loose matches use the actual matched span, not the supplied anchor length", async () => {
    const before = text(rows()).replace("row-0600", "target   ");
    const after = before.replace("target   ", "updated");
    const { result, patch } = await edited(before, [{ oldString: "target    ", newString: "updated" }], after);
    expect(result.matchedLoosely).toEqual(["edit 1 matched ignoring trailing-whitespace"]);
    expect(applyStrictLf(before, patch)).toBe(after);
  });

  it("R8 RED: planner exposes raw UTF-16 before/after offsets in splice order", () => {
    const before = text(rows()).replace("row-0001", "😀 head");
    const edits = [
      { oldString: "row-1000", newString: "last" },
      { oldString: "row-0100", newString: "first\ninserted" }
    ];
    const outcome = applyFileEdits(before, edits);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error(outcome.error);
    const ranges = (outcome as typeof outcome & { editRanges?: readonly EditRange[] }).editRanges;
    const firstBefore = before.indexOf("row-0100");
    const lastBefore = before.indexOf("row-1000");
    const firstAfter = outcome.updated.indexOf("first");
    const lastAfter = outcome.updated.indexOf("last");
    expect(ranges).toEqual([
      [firstBefore, firstBefore + 8, firstAfter, firstAfter + "first\ninserted".length],
      [lastBefore, lastBefore + 8, lastAfter, lastAfter + 4]
    ]);
    const options: LocalOptions = { editRanges: ranges ?? [], context: 0 };
    const patch = unifiedDiff("large.txt", before, outcome.updated, options);
    expect(applyStrictLf(before, patch)).toBe(outcome.updated);
  });

  it("C1 CONTROL: small-file output remains exactly the legacy rendering", async () => {
    const f = fixture("a\nb\nc\n");
    const result = await f.run([{ oldString: "b", newString: "B" }]);
    expect(requiredDiff(result)).toBe([
      "diff --git a//app/large.txt b//app/large.txt", "--- a//app/large.txt", "+++ b//app/large.txt",
      "@@ -1,3 +1,3 @@", " a", "-b", "+B", " c"
    ].join("\n"));
    expect(f.writes).toEqual(["a\nB\nc\n"]);
  });

  it("C2 CONTROL: an unhinted large legacy diff still returns the established empty fallback", () => {
    const before = text(rows());
    expect(unifiedDiff("large.txt", before, before.replace("row-0100", "changed"))).toBe("");
    expect(unifiedDiff("same.txt", before, before)).toBe("");
  });

  it("C3 CONTROL: structured review retains explicit budget and representation refusals", () => {
    const before = text(rows());
    const start = before.indexOf("row-0100");
    const options: LocalOptions = { editRanges: [[start, start + 8, start, start + 7]] };
    expect(structuredUnifiedDiff("large.txt", before, before.replace("row-0100", "changed"), options))
      .toMatchObject({ status: "unavailable", reason: "budget" });
    expect(structuredUnifiedDiff("small.txt", "a", "a\n"))
      .toMatchObject({ status: "unavailable", reason: "unrepresented-change" });
  });

  it("C4 CONTROL: one over-budget window and cumulative local-cell exhaustion both fail closed", async () => {
    const before = text(rows());
    const after = text(rows().map((row) => `different-${row}`));
    const f = fixture(before);
    // The shipping planner bounds context preservation per edit. Adjacent edits still merge
    // into one over-budget diff window, without hitting that earlier planner refusal.
    const result = await f.run([rows().slice(0, 600), rows().slice(600)].map((part) => ({
      oldString: text(part), newString: text(part.map((row) => `different-${row}`))
    })));
    expect(result.ok).toBe(true);
    expect(f.writes).toEqual([after]);
    expect((result.evidence as JsonObject).diff).toBeUndefined();
    const left = "a\n".repeat(710), middle = "keep\n".repeat(80), right = "c\n".repeat(710);
    const oldText = left + middle + right;
    const newText = "b\n".repeat(710) + middle + "d\n".repeat(710);
    const second = left.length + middle.length;
    const options: LocalOptions = { editRanges: [[0, left.length, 0, left.length], [second, oldText.length, second, newText.length]] };
    expect(unifiedDiff("large.txt", oldText, newText, options)).toBe("");
  });

  it("C5 CONTROL: an omitted changed region invalidates the entire candidate diff", () => {
    const before = text(rows());
    const after = before.replace("row-0100", "NEW-0100").replace("row-1000", "NEW-1000");
    const start = before.indexOf("row-0100");
    const options: LocalOptions = { editRanges: [[start, start + 8, start, start + 8]] };
    expect(unifiedDiff("large.txt", before, after, options)).toBe("");
  });

  it.each(["CRLF", "missing-final-LF"] as const)("C6 CONTROL: unsupported large %s representation keeps edits but omits the preview", async (kind) => {
    const before = kind === "CRLF" ? text(rows()).replaceAll("\n", "\r\n") : rows().join("\n");
    const f = fixture(before);
    const result = await f.run([{ oldString: "row-0100", newString: "changed" }]);
    expect(result.ok).toBe(true);
    expect(f.writes).toEqual([before.replace("row-0100", "changed")]);
    expect((result.evidence as JsonObject).diff).toBeUndefined();
  });

  it.each([
    [NaN, 8, 0, 8], [-1, 8, 0, 8], [8, 0, 0, 8], [0, 100_000, 0, 8], [0.5, 8, 0, 8]
  ] as const)("C7 CONTROL: malformed range %j is not review evidence", (...range) => {
    const before = text(rows());
    const options: LocalOptions = { editRanges: [range] };
    expect(unifiedDiff("large.txt", before, before.replace("row-0001", "NEW-0001"), options)).toBe("");
  });

  it("C8 CONTROL: mapped-offset work has a bound independent of local LCS cells", () => {
    const before = text(rows());
    const options: LocalOptions = { editRanges: Array.from({ length: 20 }, () => [0, 8, 0, 8] as const) };
    expect(unifiedDiff("large.txt", before, before.replace("row-0001", "NEW-0001"), options)).toBe("");
  });

  it("C9 CONTROL: incomplete/unsorted mappings and invalid context cannot produce partial evidence", () => {
    const before = text(rows());
    const after = before.replace("row-0100", "NEW-0100").replace("row-1000", "NEW-1000");
    const a = before.indexOf("row-0100"), b = before.indexOf("row-1000");
    for (const options of [
      { editRanges: [[b, b + 8, b, b + 8], [a, a + 8, a, a + 8]] },
      { editRanges: [[a, a + 8, a + 9, a + 17]] },
      { editRanges: [[a, a + 8, a, a + 8], [b, b + 8, b, b + 8]], context: -1 }
    ] satisfies LocalOptions[]) expect(unifiedDiff("large.txt", before, after, options)).toBe("");
  });

  it("C10 CONTROL: failed/overlapping edits still perform zero writes", async () => {
    for (const edits of [
      [{ oldString: "row-0100", newString: "changed" }, { oldString: "missing", newString: "new" }],
      [{ oldString: "row-0100", newString: "changed" }, { oldString: "row-0100\nrow-0101", newString: "overlap" }]
    ]) {
      const f = fixture(text(rows()));
      expect((await f.run(edits)).ok).toBe(false);
      expect(f.writes).toEqual([]);
    }
  });
});
