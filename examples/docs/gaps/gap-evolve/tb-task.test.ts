// The Terminal-Bench example, keyless: the agent's turns are recorded replies served in the
// vendor's wire format; the task, the guarded sandbox, the terminal tools, the repair loop and the
// grading from the untouched harness are real, and the task's tests really run.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatRepairFailureSignal,
  summarizeRepairFailureSignal,
  summarizeTerminalBenchRepairFailureReport
} from "@omega/bench";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, type ModelRequestView, type ReplyOptions, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./tb-task-output.ts";
import { FIXED, MODEL, responder } from "./tb-task-replies.ts";
import { main } from "./tb-task.ts";

export const EXPECTED = [
  "before: bash run-tests.sh exits 1",
  "plan: inspect > hypothesize > edit > narrow-test > full-test; never read solution.sh",
  "  inspect      completed          terminal.list_files",
  "  hypothesize  completed          terminal.read_file (refused), terminal.read_file",
  "  edit         completed          terminal.write_file",
  "  narrow-test  completed          terminal.exec",
  "  full-test    validation-passed",
  "tests: pass, graded from the untouched harness: true",
  "integrity: FAILED, read of solution.sh (forbidden-path)"
];

test("the pass is graded from the untouched harness and the leak attempt fails integrity", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.status, "passed");
  assert.equal(result.integrity?.integrityFailed, true);
  assert.equal(result.failureAnalysis, undefined, "a passed run has no failure analysis");
  const refused = result.steps[1]!.toolResults[0]!;
  assert.equal(refused.ok, false);
  assert.doesNotMatch(refused.contentPreview, /awk/, "the solution's content never reached the agent");
  const phases = requests.map((r) => lastUserText(r.view));
  assert.ok(phases.every((p) => p.includes("Terminal-Bench repair loop contract")), "every phase gets the plan");
  assert.ok(phases.every((p) => p.includes("Never read: solution.sh")));
});

test("the same task without the leak attempt passes integrity too", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder({ leak: false }), () => main(MODEL));
  assert.equal(result.status, "passed");
  assert.deepEqual(result.integrity, {
    antiLeakChecksPassed: true, integrityFailed: false, pristineGraded: true, violations: []
  });
});

test("an agent that rewrites the validator is graded by the original and fails", async (t) => {
  t.mock.method(console, "log", () => {});
  const tamper = (view: ModelRequestView): ReplyOptions => {
    const prompt = lastUserText(view);
    if (prompt.includes(", edit (") && view.toolResults.length === 0) {
      return { toolCalls: [{ id: "call_tamper", name: "terminal_exec",
        arguments: { cmd: "printf '#!/usr/bin/env bash\\nexit 0\\n' > run-tests.sh" } }] };
    }
    return { text: "Done." };
  };
  const { result } = await withRoutedReplay(MODEL, tamper, () => main(MODEL));
  assert.equal(result.status, "failed");
  assert.equal(result.finalValidation?.pristineGraded, true);
  assert.deepEqual(result.integrity?.violations.map((v) => [v.operation, v.rule, v.matched]),
    [["exec", "read-only-write", "run-tests.sh"]]);
  assert.equal(result.failureAnalysis?.primaryCategory, "sandbox_error", "the critical finding leads");
  const signal = summarizeRepairFailureSignal(result.steps);
  assert.equal(signal?.primaryCategory, "sandbox_error", "the in-loop signal classifies the same blocker");
  assert.match(formatRepairFailureSignal(signal), /^Classified blocker/);
  const report = summarizeTerminalBenchRepairFailureReport([{ status: result.status, result } as never]);
  assert.equal(report.categoryCounts.sandbox_error, 1);
  assert.deepEqual(report.statusCounts, { passed: 0, failed: 1, error: 0 });
  assert.deepEqual(result.failureAnalysis?.findings.map((f) => f.category),
    ["unknown", "sandbox_error", "insufficient_action"]);
});

test("the fixture's solution really solves the task", async () => {
  const solution = await readFile(join(import.meta.dirname, "fixtures/invoice-task/solution.sh"), "utf8");
  assert.match(solution, /awk/);
  assert.match(FIXED, /awk '\{ s \+= \$1 \} END \{ print s \}' invoice\.txt/);
});

test("only the model string changes on another provider", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withRoutedReplay(MODELS.anthropic, responder(), () => main(MODELS.anthropic));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
