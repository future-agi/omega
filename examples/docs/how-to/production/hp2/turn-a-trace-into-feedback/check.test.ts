// Tests "Turn a trace into feedback": the output block, what the trace file and the learning store
// hold, the regression suite built from the trace, what the model was shown on each run, and the
// feedback-from-eval variation. The model is the real OpenAI provider code against recorded
// responses; `omega` is the built CLI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FileTraceSink, type EvalSuite } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { mask } from "../support/omega-cli.ts";
import { DOWN_ANSWER, QUESTION, main, walkthrough } from "./check.ts";
import { recordReplay } from "./record-replay.ts";
import { replay } from "./trace-to-feedback.ts";

test("check that it works: capture, regression suite, and a replay that passes only once fixed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, feedback } = await main();
  assert.equal(feedback.exit, 0, feedback.stderr);
  assert.deepEqual(lines, [
    "production run <trace id>: I couldn't look up order A-100: the order service did not answer.",
    "  lookup_order: ok=false, error=Order service timed out",
    "$ bash feedback.sh <trace id>",
    "trace learning feedback <trace id>",
    "source: trace",
    "trace events: 33",
    "experiences: 2",
    "items: 2",
    "- <learning id>: candidate Resolve contract issues before executing agent order-desk again.",
    "- <learning id>: candidate Fix or route around runtime tool lookup_order after trace <trace id>",
    "(exit 0)",
    "regressions/order-lookup-timeout.eval.json: trace-shape, no-run-failure, turn-budget, tool-sequence, tool-success-rate, expected-output-contains",
    "replay, order service still down: failed (expected-output-contains)",
    "replay, order service fixed: passed"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("steps 1-4: the files each step writes, and what the model was shown on each run", async () => {
  const { project, requests } = await walkthrough();
  try {
    // Step 1: the trace file holds the run, with the tool's failure and its error text.
    const events = await new FileTraceSink(`${project.dir}/.omega/traces/production.json`).list();
    const finished = events.filter((event) => event.kind === "tool.finished");
    assert.deepEqual(finished.map((event) => [event.data.name, event.data.ok, event.data.error]), [
      ["lookup_order", false, "Order service timed out"]
    ]);
    const traceId = events[0]!.traceId;
    assert.ok(events.every((event) => event.traceId === traceId), "one run, one trace id");

    // Step 2: both items are candidates in the CLI's learning store; neither is promoted.
    const items = project.readJson<{ status: string; content: string; metadata: { eventKind: string } }[]>(".omega/learning.json");
    assert.deepEqual(items.map((item) => [item.status, item.metadata.eventKind, mask(item.content)]), [
      ["candidate", "agent.contract.evaluated", "Resolve contract issues before executing agent order-desk again."],
      ["candidate", "tool.finished", "Fix or route around runtime tool lookup_order after trace <trace id> failed: Order service timed out"]
    ]);

    // Step 3: the regression case replays the question, with the traced path as its judges.
    const suite = project.readJson<EvalSuite>("regressions/order-lookup-timeout.eval.json");
    const [only] = suite.cases;
    assert.equal(suite.cases.length, 1);
    assert.equal(only!.input, QUESTION);
    assert.deepEqual(only!.tags, ["regression", "trace-replay"]);
    assert.equal(only!.metadata?.sourceTraceId, traceId);
    assert.deepEqual(Object.fromEntries((only!.judges ?? []).map((judge) => [judge.id, judge.params])), {
      "trace-shape": { kinds: ["run.started", "model.requested", "model.responded", "run.finished"] },
      "no-run-failure": { kinds: ["run.failed"] },
      "turn-budget": { max: 2 },
      "tool-sequence": { names: ["lookup_order"], mode: "exact" },
      "tool-success-rate": { min: 0 },
      "expected-output-contains": { all: ["shipped"] }
    });

    // Each run asked the model the question, offered lookup_order, and showed it the tool's result.
    assert.equal(requests.length, 6);
    assert.ok(requests.every((request) => request.view.tools.includes("lookup_order")));
  } finally {
    project.remove();
  }
});

test("variation: a recorded replay is something feedback-from-eval can learn from", async () => {
  const { project } = await walkthrough();
  const before = process.cwd();
  try {
    process.chdir(project.dir);
    const suite = project.readJson<EvalSuite>("regressions/order-lookup-timeout.eval.json");
    const exchanges = [
      replyExchange(MODELS.openai, {
        id: "v1", toolCalls: [{ id: "call_v", name: "lookup_order", arguments: { orderId: "A-100" } }]
      }),
      replyExchange(MODELS.openai, { id: "v2", text: DOWN_ANSWER })
    ];
    const { result: runId } = await withReplay({ exchanges }, async () => {
      const result = await replay(suite, { down: true });
      assert.equal(result.passed, false);
      return recordReplay(suite, result);
    });
    const run = await project.omega(["learning", "feedback-from-eval", runId, "--spec", "omega.agent.json",
      "--eval-store", ".omega/evals.json"]);
    assert.equal(run.exit, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`^learning feedback ${runId}$`, "m"));
    assert.match(run.stdout, /^source: eval_run$/m);
    assert.match(run.stdout, /^experiences: 1$/m, "one experience per failed case");
    assert.match(run.stdout, /^items: 1$/m);
  } finally {
    process.chdir(before);
    project.remove();
  }
});
