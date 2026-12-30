// Pins every transcript the Evals and releases troubleshooting page shows, and checks that the page's
// fixed suite (summarizer.eval.json) has judges, passes on a good reply and fails on a bad one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createOmega, type ModelProvider } from "@omega/core";
import { CASES, failedReasons, main, releaseStatus } from "./cli.ts";

const HERE = "examples/docs/help/troubleshooting/hl2/evals";

test("an invalid suite is refused before any case runs, with exit 1 and the path of the bad field", () => {
  const refusals: Record<string, string> = {
    "unknown-kind": "$.cases[0].judges[0].kind is not a supported eval judge.",
    "bad-mode": '$.cases[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "Exact".',
    "no-cases": "EvalSuite requires at least one case.",
    "missing-param": "Judge output.exact of case a cannot score: output.exact requires string param: text.\nNothing was run."
  };
  for (const [name, message] of Object.entries(refusals)) {
    const run = main(name);
    assert.deepEqual(run.statuses, [1], name);
    assert.ok(run.transcript.endsWith(`\n${message}\n(exit status 1)`), name);
  }
});

test("a suite with no judges passes with a warning; the fixed suite has judges on the suite and the case, and passes", () => {
  const empty = main("checks-nothing");
  assert.deepEqual(empty.statuses, [0]);
  assert.ok(empty.transcript.includes("Result: passed (1/1 cases, score 1.000)"));
  assert.ok(empty.transcript.includes("\nWarning: 1 of 1 cases has no judge (case a): it passes whatever the agent answers."));
  const fixed = main("fix-judges");
  assert.deepEqual(fixed.statuses, [0]);
  assert.ok(fixed.transcript.includes("- keeps-the-error: passed score=1.000 trace=<trace>"));
  const suite = JSON.parse(readFileSync(join(HERE, "summarizer.eval.json"), "utf8"));
  assert.equal(suite.judges.length, 2);
  assert.equal(suite.cases[0].judges[0].kind, "output.contains");
});

test("a failing case exits 1 and says why under the case; --json carries the reply and the judge's reason", () => {
  const failed = main("case-fails");
  assert.deepEqual(failed.statuses, [1]);
  assert.ok(failed.transcript.includes("Result: failed (0/1 cases, score 0.000)"));
  assert.ok(failed.transcript.includes("- keeps-the-error: failed score=0.000 trace=<trace>; failed: output.contains\n  output: Echo: Ticket 4411: CSV export in Reports fails with error 500.\n  reason: output.contains: Output contained 0/1 expected text fragment(s). Missing expected text: \"HTTP 500\".\n(exit status 1)"));
  const reasons = failedReasons();
  assert.deepEqual(reasons.statuses, [1, 0]);
  assert.match(
    reasons.transcript,
    /\nEcho: Ticket 4411: CSV export in Reports fails with error 500\.\noutput\.contains: Output contained 0\/1 expected text fragment\(s\)\. Missing expected text: "HTTP 500"\.$/
  );
});

test("the fixed suite fails a reply that drops the error, on output.contains", async () => {
  const vague: ModelProvider = {
    id: "vague-model",
    supports: ["text"],
    generate: async () => ({ content: "Ticket 4411: CSV export in Reports is broken." })
  };
  const app = createOmega({
    providers: [vague],
    agents: [{ id: "ticket-summarizer", name: "Ticket summarizer", instructions: "Summarize.", model: "vague-model", tools: [] }]
  });
  const result = await app.evaluate(JSON.parse(readFileSync(join(HERE, "summarizer.eval.json"), "utf8")));
  assert.equal(result.passed, false);
  const failing = result.caseResults[0]!.judgeResults.filter((judge) => !judge.passed);
  assert.deepEqual(failing.map((judge) => [judge.kind, judge.reason]), [
    ["output.contains", 'Output contained 1/2 expected text fragment(s). Missing expected text: "error 500".']
  ]);
});

test("a spec with an unregistered tool is blocked by eval and by contract", () => {
  const run = main("blocked-contract");
  assert.deepEqual(run.statuses, [1, 1]);
  assert.ok(run.transcript.includes("Agent contract blocked:\n$.tools[0]: No tool is registered for 'search_docs'."));
  assert.ok(run.transcript.includes("Tools: search_docs:missing"));
  assert.ok(run.transcript.includes("- ERROR tool.missing $.tools[0]: No tool is registered for 'search_docs'."));
});

test("release create exits 0 on a record that is not ready; promote refuses it with exit 1", () => {
  const created = main("release-review");
  assert.deepEqual(created.statuses, [0]);
  assert.match(created.transcript, /\nOmega release: review_required\n/);
  const promoted = main("release-promote");
  assert.deepEqual(promoted.statuses, [0, 1]);
  assert.match(promoted.transcript, /\nPromotion refused: <release> -> development\n/);
  const status = releaseStatus();
  assert.deepEqual(status.statuses, [0, 0]);
  assert.match(status.transcript, /\nreview_required$/);
  assert.ok(Object.keys(CASES).length >= 10);
});
