import assert from "node:assert/strict";
import { test } from "node:test";
import { buildJScoreReport, runJudgeValidation, type JudgeModel } from "@omega/memory/eval";
import { standInJudge } from "./stand-in-judge.ts";
import { docsRunInput, main } from "./report.ts";

test("the report prices refusals and the output cap next to one unprefixed headline", async (t) => {
  t.mock.method(console, "log", () => {});
  const { input, report } = await main(standInJudge);
  const value = (prefix: string) => report.metrics.find((m) => m.name.startsWith(prefix))?.value;

  // Identity fields are carried onto the report.
  assert.equal(report.benchmarkId, "docs-locomo-toy");
  assert.equal(report.split, "v1");
  assert.equal(report.source, input.source);
  assert.equal(report.systemUnderTest, "InMemoryMemoryStore hybrid");
  assert.equal(report.grader.kind, "llm-judge");
  assert.equal(report.grader.runs, 3);
  assert.equal(report.startedAt, "2026-09-25T09:00:00.000Z");
  assert.equal(report.finishedAt, "2026-09-25T09:05:00.000Z");
  // available and exclusions become the denominator.
  assert.deepEqual(report.denominator, {
    scored: 4, available: 5, exclusions: [{ reason: "adversarial category is not scored", count: 1 }]
  });

  // Exactly one unprefixed row: the headline.
  assert.deepEqual(report.metrics.filter((m) => !m.name.startsWith("[")).map((m) => m.value), [0.5]);
  assert.equal(value("[asymmetry] refusal rate"), 0.25);
  assert.equal(value("[bound] J-score ceiling if every refusal"), 0.75);
  assert.ok(Math.abs(value("[subset] J-score on the answers that were not refusals")! - 2 / 3) < 1e-12);
  // answererMaxOutputTokens is named in the truncation row.
  assert.ok(report.metrics.some((m) => m.name.includes("maxOutputTokens=1024")));
  // extraMetrics are appended after the arm's own rows.
  assert.equal(report.metrics.at(-1)?.name, "[control] J-score with no memory");
  // The per-type breakdown partitions the headline.
  assert.equal(report.metrics[0]!.byType?.reduce((sum, row) => sum + row.n, 0), 4);

  // validation, discrimination, cost, competitorMaxOutputTokens and extraNotes land in the notes.
  const notes = report.notes ?? [];
  assert.ok(notes.some((note) => note.startsWith("JUDGE VALIDATED BEFORE SCORING")));
  assert.ok(notes.some((note) => note.includes("the systems being compared against used 1024")));
  assert.ok(notes.some((note) => note.startsWith("Judge discrimination on adversarial pairs") &&
    note.includes("discrimination 1.0000")));
  assert.ok(notes.some((note) => note.startsWith("Cost of the judged run")));
  assert.equal(notes.at(-1), "Four questions, for the docs.");

  // Without competitorMaxOutputTokens, the note says the budget must be stated.
  const { competitorMaxOutputTokens: _omit, ...withoutCompetitor } = input;
  const plain = buildJScoreReport(withoutCompetitor);
  assert.ok(plain.notes?.some((note) => note.includes("competitor's budget is not recorded")));
});

test("a judge that fails validation cannot reach a report", async () => {
  const input = await docsRunInput(standInJudge);
  const alwaysCorrect: JudgeModel = { id: "always-correct", complete: async () => '{"label": "CORRECT"}' };
  const judge = {
    provenance: input.validation.judge,
    buildPrompt: () => "grade",
    parse: (raw: string) => (raw.includes("CORRECT") ? 1 : 0)
  };
  const failing = await runJudgeValidation(alwaysCorrect, judge, { runs: 3 });
  assert.throws(() => buildJScoreReport({ ...input, validation: failing }), /FAILED validation gate/);
});
