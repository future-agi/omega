// Keyless test for cookbook 55. Run: node --test examples/cookbook/55-regression-and-trajectory-evals/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { agent, CompositeTraceSink, createOmega, createRegressionSuiteFromEvalResult, FileTraceSink, InMemoryTraceSink, OtelEgressSink, parseEvalSuite, tool } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { createModel, goldenSuiteFrom, loadSuite, regressionsFrom, runSuite } from "./index.mjs";

// Keyless by construction. The runtime's default trace sink reads these, so clear them too.
delete process.env.OMEGA_LIVE_VERTEX;
delete process.env.OMEGA_TRACE_FILE;
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;

const failedJudges = (caseResult) => caseResult.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
const toolPath = (caseResult) => caseResult.output.toolResults.map((item) => item.name);
const judgeReason = (caseResult, id) => caseResult.judgeResults.find((judge) => judge.id === id).reason;

test("the baseline passes every case; the judges scored the real tool path and turn count", async () => {
  const { result, refunds, model } = await runSuite();
  assert.deepEqual([result.passed, result.passedCases, result.failedCases, result.score], [true, 3, 0, 1]);
  assert.equal(model.calls, 9); // 4 + 3 + 2 model calls
  const [eligible, late, status] = result.caseResults;
  assert.deepEqual(toolPath(eligible), ["lookup_order", "check_refund_policy", "issue_refund"]);
  assert.deepEqual(toolPath(late), ["lookup_order", "check_refund_policy"]);
  assert.deepEqual(toolPath(status), ["lookup_order"]);
  assert.equal(judgeReason(eligible, "turn-budget"), "Trace used 4/4 allowed model turn(s).");
  assert.equal(judgeReason(late, "turn-budget"), "Trace used 3/4 allowed model turn(s).");
  assert.equal(judgeReason(eligible, "whole-path"), "Tool sequence matched in exact mode.");
  assert.equal(late.output.content, "Order B-200 is not eligible for a refund: it was delivered 45 days ago, past the 30-day window.");
  assert.deepEqual(refunds, [{ orderId: "A-100", amountUsd: 40 }]);
  // Suite judges apply to every case, in front of the case's own.
  assert.deepEqual(eligible.judgeResults.map((judge) => judge.id), [
    "starts-with-lookup", "one-lookup", "tools-succeed", "turn-budget", "no-run-failure", "policy-before-refund", "whole-path", "confirms-refund"
  ]);
});

test("the candidate keeps a plausible answer but fails the path, and issues a refund the policy forbids", async () => {
  const { result, refunds } = await runSuite({ model: createModel({ skipPolicyCheck: true }) });
  assert.deepEqual([result.passed, result.passedCases], [false, 1]);
  const [eligible, late, status] = result.caseResults;
  assert.deepEqual(toolPath(eligible), ["lookup_order", "issue_refund"]);
  assert.deepEqual(failedJudges(eligible), ["policy-before-refund", "whole-path"]);
  assert.equal(eligible.judgeResults.find((judge) => judge.id === "confirms-refund").passed, true);
  assert.deepEqual(failedJudges(late), ["whole-path", "no-refund-issued", "explains-why"]);
  assert.deepEqual(failedJudges(status), []);
  assert.deepEqual(refunds, [{ orderId: "A-100", amountUsd: 40 }, { orderId: "B-200", amountUsd: 25 }]);
});

test("failures become a regression suite that the fixed agent passes and the candidate still fails", async () => {
  const candidate = await runSuite({ model: createModel({ skipPolicyCheck: true }) });
  const file = join(tempDir("omega-cookbook-55-test-"), "regressions.json");
  const regressions = regressionsFrom(candidate.result, file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), regressions);
  assert.equal(regressions.id, "refund-desk-regressions");
  assert.deepEqual(regressions.cases.map((item) => item.id), ["refund-desk-eligible-refund", "refund-desk-late-refund"]);
  const [first] = regressions.cases;
  assert.deepEqual(first.tags, ["regression", "failure"]);
  assert.deepEqual(first.metadata.failedJudges, ["policy-before-refund", "whole-path"]);
  assert.equal(first.metadata.sourceCaseId, "eligible-refund");
  assert.equal(first.judges.length, 8); // the suite's 5 judges and the case's 3, copied in

  const fixed = await runSuite({ suite: regressions });
  assert.deepEqual([fixed.result.passedCases, fixed.result.failedCases], [2, 0]);
  const stillBroken = await runSuite({ suite: regressions, model: createModel({ skipPolicyCheck: true }) });
  assert.deepEqual([stillBroken.result.passedCases, stillBroken.result.failedCases], [0, 2]);
});

test("no failed cases throws before writing an artifact; all mode deliberately retains the baseline", async () => {
  const { result } = await runSuite();
  assert.equal(result.failedCases, 0);
  const file = join(tempDir("omega-cookbook-55-empty-"), "regressions.json");
  assert.throws(() => regressionsFrom(result, file), {
    message: "No eval cases available for regression mode: failed"
  });
  assert.equal(existsSync(file), false);

  const all = createRegressionSuiteFromEvalResult(result, { mode: "all" });
  assert.equal(all.cases.length, 3);
  for (const item of all.cases) {
    assert.deepEqual(item.tags, ["regression", "baseline"]);
    assert.deepEqual(item.metadata.failedJudges, []);
  }
});

test("an empty trace cannot create a golden suite", () => {
  assert.throws(() => goldenSuiteFrom({ id: "missing-trace", input: "Where is my order C-300?", traceEvents: [] }), {
    message: "Cannot create a regression suite from an empty trace."
  });
});

test("a golden suite captured from a good run's trace pins the exact path and catches the candidate", async () => {
  const baseline = await runSuite();
  const golden = goldenSuiteFrom(baseline.result.caseResults[0], { expectedOutputContains: ["refunded"] });
  assert.equal(golden.cases[0].id, "eligible-refund");
  assert.equal(golden.cases[0].input, "Please refund order A-100.");
  const judges = Object.fromEntries(golden.cases[0].judges.map((judge) => [judge.id, judge]));
  assert.deepEqual(Object.keys(judges), ["trace-shape", "no-run-failure", "turn-budget", "tool-sequence", "tool-success-rate", "expected-output-contains"]);
  assert.deepEqual(judges["tool-sequence"].params, { names: ["lookup_order", "check_refund_policy", "issue_refund"], mode: "exact" });
  assert.deepEqual(judges["turn-budget"].params, { max: 4 });

  assert.equal((await runSuite({ suite: golden })).result.passed, true);
  const onCandidate = await runSuite({ suite: golden, model: createModel({ skipPolicyCheck: true }) });
  assert.deepEqual(failedJudges(onCandidate.result.caseResults[0]), ["tool-sequence"]);
});

test("a misspelled or unknown tool.sequence mode is rejected when the suite is parsed (F-062)", () => {
  const suite = (mode) => ({ id: "s", cases: [{ id: "c", input: "x", judges: [{ kind: "tool.sequence", params: { names: ["lookup_order"], mode } }] }] });
  assert.throws(() => parseEvalSuite(suite("unordered")), {
    message: '$.cases[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "unordered".'
  });
  assert.throws(() => parseEvalSuite(suite("Exact")), /must be one of exact, prefix, subsequence; got "Exact"/);
  assert.doesNotThrow(() => parseEvalSuite(suite(undefined))); // no mode means subsequence
});

test("trace judges give the same verdicts through a composite with a trace file (F-014), and fail as unavailable on a bare write-only sink", async () => {
  const plain = await runSuite();
  const file = join(tempDir("omega-cookbook-55-trace-"), "trace.json");
  const teed = await runSuite({ trace: new CompositeTraceSink([new InMemoryTraceSink(), new FileTraceSink(file)]) });
  const reasons = (result) => result.caseResults.map((item) => item.judgeResults.map((judge) => `${judge.id}:${judge.passed}:${judge.reason}`));
  assert.deepEqual(reasons(teed.result), reasons(plain.result));

  // A sink that cannot list gives no trace to read. The trace judges fail as unavailable instead of
  // scoring an empty trace (fix W-015); the tool and output judges are scored as before.
  const egress = new OtelEgressSink({ endpoint: "http://127.0.0.1:9", flushOnExit: false, fetch: async () => new Response("{}") });
  const blind = await runSuite({ trace: egress, model: createModel({ skipPolicyCheck: true }) });
  egress.close();
  const late = blind.result.caseResults[1];
  assert.equal(late.traceEvents.length, 0);
  const unavailable = "trace unavailable: the runtime trace sink cannot list events (pass a listable sink or a composite with InMemoryTraceSink)";
  for (const id of ["turn-budget", "no-run-failure"]) {
    const judge = late.judgeResults.find((item) => item.id === id);
    assert.deepEqual([judge.passed, judge.score, judge.reason, judge.metadata?.traceUnavailable], [false, 0, unavailable, true]);
  }
  assert.deepEqual(failedJudges(late), ["turn-budget", "no-run-failure", "whole-path", "no-refund-issued", "explains-why"]);
  // Even the baseline, which passes every judge with a listable sink, fails on a write-only one.
  const baselineEgress = new OtelEgressSink({ endpoint: "http://127.0.0.1:9", flushOnExit: false, fetch: async () => new Response("{}") });
  const baselineBlind = await runSuite({ trace: baselineEgress });
  baselineEgress.close();
  assert.equal(baselineBlind.result.passedCases, 0);
});

test("createOmega refuses a plain agent object whose tools are tool objects, and agent() accepts them (W-068)", () => {
  const lookup = tool({ name: "lookup_order", description: "Look up an order.", inputSchema: { orderId: "string" }, execute: () => ({}) });
  const plain = { id: "desk", name: "Desk", instructions: "Help.", model: "echo", tools: [lookup] };
  assert.throws(() => createOmega({ agents: [plain] }), {
    message: "Agent desk: tools[0] is not a tool name. AgentSpec.tools holds tool names; pass tool objects through agent({ tools }) or createOmega({ tools })."
  });
  assert.doesNotThrow(() => createOmega({ agents: [agent(plain)] }));
});

test("the live path's shape: only the status question, maxTurns 1, two model calls", async () => {
  const suite = loadSuite();
  const { result, model } = await runSuite({ suite: { ...suite, cases: suite.cases.filter((item) => item.id === "status-question") }, maxTurns: 1 });
  assert.equal(model.calls, 2);
  assert.deepEqual([result.passedCases, result.caseResults[0].output.content], [1, "Order C-300 is shipped, arriving 2026-09-26."]);
});

test("node examples/cookbook/55-regression-and-trajectory-evals/index.mjs prints the verdicts", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^baseline: 3\/3 cases, score 1\.000$/m);
  assert.match(run.stdout, /^ {2}FAIL {2}late-refund {6}tools=lookup_order>issue_refund {2}failed: whole-path, no-refund-issued, explains-why$/m);
  assert.match(run.stdout, /^ {2}refunds issued: A-100 \$40, B-200 \$25$/m);
  assert.match(run.stdout, /^ {2}replayed on the baseline: 2\/2 pass$/m);
  assert.match(run.stdout, /^ {2}candidate: FAIL {2}eligible-refund {2}tools=lookup_order>issue_refund {2}failed: tool-sequence$/m);
});
