// Tests "Catch regressions": the verdicts on the desk and on the candidate (the page's output
// block), what the model was shown, the regression suite each step writes and runs, the golden-suite
// and CLI variations, and the limits the page states. The model is recorded OpenAI responses.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agent, createOmega, createProviderFromModel, parseEvalSuite } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { scratchProject } from "../support/omega-cli.ts";
import { checkRegressions, evaluate, keepFailures, pinReviewedRun, suite } from "./catch-regressions.ts";
import { CANDIDATE, followsTheRule, main, skipsTheCheck } from "./check.ts";
import { RULES, createResetDesk } from "./reset-desk.ts";

const PROJECT = fileURLToPath(new URL("./project", import.meta.url));

test("check that it works: the candidate's answers read well, and the path judges fail it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const outcome = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "$ the desk as it is",
    "PASS  verified-user  lookup_account > verify_identity > send_reset_link",
    "PASS  wrong-code  lookup_account > verify_identity",
    "$ a candidate change that drops the identity check",
    "FAIL  verified-user  lookup_account > send_reset_link  failed: verify-first",
    "FAIL  wrong-code  lookup_account > send_reset_link  failed: no-link, explains",
    "reset links sent: ada@example.com, bob@example.com",
    "regressions.eval.json: reset-desk-verified-user, reset-desk-wrong-code",
    "regression suite: candidate 0/2, current desk 2/2"
  ]);
  assert.equal(outcome.current.result.passed, true);
  assert.deepEqual(outcome.current.sent, ["ada@example.com"], "the desk as it is sends one link");
  // The candidate's answer for ada still says the link was sent: only the path judge catches it.
  const ada = outcome.candidate.result.caseResults[0]!;
  assert.equal(ada.judgeResults.find((judge) => judge.id === "confirms")?.passed, true);
});

test("step 1: the suite is a valid EvalSuite, and suite judges run before each case's own", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.doesNotThrow(() => parseEvalSuite(JSON.parse(JSON.stringify(suite))));
  const { result } = await withReplay({ exchanges: followsTheRule() }, () => evaluate());
  assert.deepEqual(result.result.caseResults[0]?.judgeResults.map((judge) => judge.id),
    ["starts-with-lookup", "turn-budget", "no-run-failure", "verify-first", "sends-link", "confirms"]);
  const budget = result.result.caseResults[0]?.judgeResults.find((judge) => judge.id === "turn-budget");
  assert.equal(budget?.passed, true, "four model calls: three tool turns and the answer");
});

test("step 2: each case is a fresh run, shown the agent's instructions and its three tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: skipsTheCheck() }, () => evaluate(CANDIDATE));
  assert.equal(requests.length, 6);
  assert.ok(requests.every((request) => request.view.system.includes(CANDIDATE)));
  assert.deepEqual(requests[0]?.view.tools, ["lookup_account", "verify_identity", "send_reset_link"]);
  assert.ok(requests[3]?.view.messages.some((m) => m.role === "user" && m.text.includes("bob@example.com")));
  assert.ok(!requests[3]?.view.messages.some((m) => m.text.includes("ada@example.com")), "no history from case one");
  const current = await withReplay({ exchanges: followsTheRule() }, () => evaluate());
  assert.ok(current.requests.every((request) => request.view.system.includes(RULES)));
});

test("step 3: failures become a suite of their own; a clean result writes nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-catch-regressions-"));
  try {
    const file = join(dir, "regressions.eval.json");
    const clean = await withReplay({ exchanges: followsTheRule() }, () => evaluate());
    assert.equal(await keepFailures(clean.result.result, file), undefined);
    assert.equal(existsSync(file), false);
    const { result } = await withReplay({ exchanges: skipsTheCheck() }, () => evaluate(CANDIDATE));
    const regressions = await keepFailures(result.result, file);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), regressions);
    assert.equal(regressions?.id, "reset-desk-regressions");
    const [first, second] = regressions!.cases;
    assert.deepEqual(first?.tags, ["regression", "failure"]);
    assert.deepEqual(first?.metadata?.failedJudges, ["verify-first"]);
    assert.deepEqual(second?.metadata?.failedJudges, ["no-link", "explains"]);
    assert.deepEqual(first?.judges?.map((judge) => judge.id),
      ["starts-with-lookup", "turn-budget", "no-run-failure", "verify-first", "sends-link", "confirms"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("variation: a golden suite from a reviewed run pins its exact tool path", async (t) => {
  t.mock.method(console, "log", () => {});
  const reviewed = await withReplay({ exchanges: followsTheRule() }, () => evaluate());
  const golden = pinReviewedRun(reviewed.result.result.caseResults[0]!);
  assert.equal(golden.id, "verified-user-golden");
  assert.deepEqual(golden.cases[0]?.judges?.map((judge) => judge.id),
    ["trace-shape", "no-run-failure", "turn-budget", "tool-sequence", "tool-success-rate"]);
  const candidate = await withReplay({ exchanges: skipsTheCheck().slice(0, 3) }, async () => {
    const { app } = createResetDesk(CANDIDATE);
    return app.evaluate(golden);
  });
  assert.deepEqual(candidate.result.caseResults[0]?.judgeResults.filter((j) => !j.passed).map((j) => j.id), ["tool-sequence"]);
});

test("variation: omega eval --regression-out writes the failed cases, and runs them back", async () => {
  const project = scratchProject(PROJECT, "omega-regressions-cli-");
  try {
    // The commands the variation shows.
    const first = await project.omega(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json",
      "--regression-out", "regressions.eval.json"]);
    assert.equal(first.exit, 1);
    assert.match(first.stdout, /^Regression suite: regressions\.eval\.json \(1 failed case\)$/m);
    const again = await project.omega(["eval", "--spec", "omega.agent.json", "--suite", "regressions.eval.json"]);
    assert.equal(again.exit, 1);
    assert.match(again.stdout, /^- order-desk-gives-the-day: failed .*failed: arrival-day$/m);
    // --regression all keeps the passing cases too, tagged baseline.
    await project.omega(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json",
      "--regression-out", "all.eval.json", "--regression", "all"]);
    const all = JSON.parse(await readFile(join(project.dir, "all.eval.json"), "utf8")) as { cases: { tags: string[] }[] };
    assert.deepEqual(all.cases.map((item) => item.tags), [["regression", "baseline"], ["regression", "failure"]]);
  } finally {
    project.remove();
  }
});

test("limit: with a trace sink that cannot list, the trace judges fail whatever the agent did", async () => {
  const writeOnly = { record: async (event: unknown) => void event };
  const judged = (trace?: typeof writeOnly) => withReplay({ exchanges: [replyExchange(MODELS.openai, { id: "1", text: "Hello." })] }, () => {
    const app = createOmega({
      providers: [createProviderFromModel(MODELS.openai)],
      agents: [agent({ name: "Greeter", instructions: "Say hello.", model: MODELS.openai })],
      ...(trace !== undefined ? { trace } : {})
    });
    return app.evaluate({ id: "hello", judges: [{ id: "turn-budget", kind: "trace.max_turns", params: { max: 4 } }],
      cases: [{ id: "greets", input: "Hi" }] });
  });
  const withDefault = await judged();
  assert.equal(withDefault.result.passed, true, "the default sink can list");
  const withWriteOnly = await judged(writeOnly);
  const budget = withWriteOnly.result.caseResults[0]?.judgeResults[0];
  assert.equal(budget?.passed, false);
  assert.match(String(budget?.reason), /trace unavailable/);
});

test("step 4: the regression suite runs like any suite", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-catch-regressions-"));
  try {
    const file = join(dir, "regressions.eval.json");
    const { result } = await withReplay({ exchanges: skipsTheCheck() }, () => evaluate(CANDIDATE));
    await keepFailures(result.result, file);
    const fixed = await withReplay({ exchanges: followsTheRule() }, () => checkRegressions(file));
    assert.equal(fixed.result.passed, true);
    assert.deepEqual(fixed.result.caseResults.map((item) => item.id), ["reset-desk-verified-user", "reset-desk-wrong-code"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
