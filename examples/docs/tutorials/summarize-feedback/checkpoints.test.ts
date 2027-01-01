// "Summarize a week of feedback": one test per step. Each checks the step's Checkpoint lines and the
// effect the step adds: the schema the vendor was sent and the repair turn, the cap on items in
// flight, what the digest writer was shown, the escalations that wait while the other items finish,
// and the items a resume runs again.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentWorkflowRunOutput } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { FeedbackSummary, MODEL, readFeedback, main as step1 } from "./01-summarize-one.ts";
import { main as step2 } from "./02-fan-out.ts";
import { checkCitations, main as step3, type Digest } from "./03-reduce.ts";
import { escalationTools, nightlyDigest, onCall, pendingEscalations, main as step4 } from "./04-escalate.ts";
import { itemRuns, readSaved, resumeNight, startNight, main as step5 } from "./05-recover.ts";
import { runStep, withTempDir } from "./checkpoint.ts";
import { DIGEST, SUMMARIES, TOO_LONG, isDigestRequest, itemOf, mostInFlight, withModel } from "./replies.ts";

const IDS = Object.keys(SUMMARIES);

test("checkpoint 1: one item comes back typed, after one repair turn", async () => {
  const run = await runStep("1");
  assert.deepEqual(run.printed, [
    "succeeded: fb-03 negative, urgent: true",
    "topics: data loss, update",
    "summary: Two projects lost all their tasks after Tuesday's update."
  ]);
  assert.deepEqual((run.result as AgentWorkflowRunOutput).output, { id: "fb-03", ...SUMMARIES["fb-03"] });
  assert.equal(run.requests.length, 2, "the first reply, then the repair turn");
  for (const request of run.requests) {
    const format = (request.body as { text: { format: { type: string; strict: boolean; schema: { properties: Record<string, object> } } } }).text.format;
    assert.equal(format.type, "json_schema", "the schema goes to OpenAI as its native format");
    assert.equal(format.strict, true);
    assert.deepEqual(Object.keys(format.schema.properties), ["sentiment", "topics", "summary", "urgent"]);
    assert.deepEqual(format.schema.properties.summary, { type: "string" }, "strict mode drops maxLength");
  }
  const repair = run.requests[1]!.view.messages.at(-1)!.text;
  assert.match(repair, /\$\.summary must be at most 120 character\(s\)/);
  assert.equal(FeedbackSummary.safeParse(TOO_LONG).success, false, "the first reply really breaks the schema");
  assert.equal(TOO_LONG.summary.length, 163, "the length the page states");
});

test("step 1: the folder reads as ten items, in file order", async () => {
  const items = await readFeedback();
  assert.deepEqual(items.map((item) => item.id), IDS);
  assert.match(items[2]!.text, /^Since Tuesday's update/);
  assert.equal(MODEL, MODELS.openai, "FEEDBACK_MODEL is unset in CI");
});

test("checkpoint 2: ten summaries, in the order of the files", async () => {
  const run = await runStep("2");
  assert.equal(run.printed.length, 10);
  assert.deepEqual(run.printed.map((line) => line.slice(0, 5)), IDS);
  assert.equal(run.printed[2], "fb-03 negative URGENT Two projects lost all their tasks after Tuesday's update.");
  assert.equal(run.requests.length, 11, "one request per item, and fb-03's repair turn");
});

test("step 2: three items are in flight at most, and the results keep the input order", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withModel(11, () => mostInFlight(step2));
  assert.equal(result.most, 3, "maxConcurrency: 3");
  assert.deepEqual((result.result.output as { id: string }[]).map((item) => item.id), IDS);
});

test("checkpoint 3: the digest cites every item, and the writer was shown every summary", async () => {
  const run = await runStep("3");
  assert.deepEqual(run.printed, [
    "10 items: 3 positive, 2 neutral, 5 negative; urgent: fb-03, fb-07",
    ...DIGEST.split("\n"),
    "unknown ids: none; uncited: none"
  ]);
  assert.equal(run.requests.length, 12);
  const digest = run.requests.at(-1)!.view;
  assert.ok(isDigestRequest(digest), "the digest is the last request: it waits for every item");
  assert.deepEqual(digest.tools, [], "the writer is offered no tools");
  for (const id of IDS) assert.match(digest.messages[0]!.text, new RegExp(`"id":"${id}"`));
});

test("step 3: the citation check names ids that match no item, and items the digest leaves out", () => {
  const summaries = IDS.slice(0, 3).map((id) => ({ id, ...SUMMARIES[id]! })) as Digest["summaries"];
  assert.deepEqual(checkCitations({ summaries, digest: "Two issues [fb-01, fb-99]." }), {
    unknown: ["fb-99"],
    uncited: ["fb-02", "fb-03"]
  });
});

test("checkpoint 4: two escalations wait while eight items finish; the decisions resume them", async () => {
  const run = await runStep("4");
  assert.deepEqual(run.printed, [
    "waiting: 8 of 10 items done, 2 wait",
    "summaries[2]/escalate/on-call: fb-03 Two projects lost all their tasks after Tuesday's update.",
    "summaries[6]/escalate/on-call: fb-07 Charged twice for the March invoice; wants one refunded.",
    "succeeded: incident fb-03, incident fb-07, paged fb-03",
    "10 items: 3 positive, 2 neutral, 5 negative; urgent: fb-03, fb-07"
  ]);
  const { waiting, run: done, log } = run.result as { waiting: AgentWorkflowRunOutput; run: AgentWorkflowRunOutput; log: string[] };
  assert.equal(log.filter((line) => line.startsWith("incident")).length, 2, "the resume did not open the incidents again");
  assert.equal(run.requests.length, 12, "the resume made one model call: the digest");
  assert.ok(isDigestRequest(run.requests[11]!.view));
  assert.ok(!run.requests.slice(0, 11).some((request) => isDigestRequest(request.view)), "no digest while items wait");
  assert.equal(waiting.checkpoints.at(-1)!.phase, "waiting");
  assert.ok(itemRuns(done).every((child) => child.status === "succeeded"));
});

test("step 4: a decision answers only its own item; the other escalation keeps waiting", async () => {
  const log: string[] = [];
  await withModel(11, async () => {
    const items = await readFeedback();
    const app = (await import("./01-summarize-one.ts")).feedbackApp(escalationTools(log));
    const waiting = await app.runWorkflow(nightlyDigest, { items });
    const [first] = pendingEscalations(items, waiting);
    const { AgentWorkflowRunner } = await import("@future-agi/omega-core");
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const answers = { workflowApprovals: { [first!.approvalId]: onCall(first!.input as never) } };
    const again = await runner.resume(nightlyDigest.workflow, { input: { items }, metadata: answers }, {
      checkpoint: waiting.checkpoints.at(-1)!
    });
    assert.equal(again.status, "waiting");
    assert.deepEqual(pendingEscalations(items, again).map((request) => request.approvalId), ["summaries[6]/escalate/on-call"]);
  });
  assert.deepEqual(log, ["incident fb-03", "incident fb-07", "paged fb-03"]);
});

test("checkpoint 5: after fb-06 fails, the resume runs only the items that did not finish", async () => {
  const run = await runStep("5");
  assert.deepEqual(run.printed, [
    "failed: Map step summaries failed at item 5 (child workflow summarize-and-escalate-one-item): " +
      'Model provider openai:gpt-6-luna failed: 503 {"error":{"message":"The server is overloaded. ' +
      'Try again later.","type":"server_error"}}',
    "saved: the failed checkpoint of round 1",
    "waiting after resume",
    "  kept: fb-01, fb-02, fb-04, fb-05, fb-08",
    "  resumed: fb-03, fb-07",
    "  run again: fb-06",
    "  first run: fb-09, fb-10",
    "succeeded after the on-call decisions: incident fb-03, incident fb-07, paged fb-03"
  ]);
  // fb-01 to fb-08 (with fb-03's repair turn) before the failure; fb-06, fb-09 and fb-10 on the
  // resume; the digest after the decisions.
  const asked = run.requests.map((request) => itemOf(request.view) ?? "digest");
  assert.deepEqual(asked.slice(9), ["fb-06", "fb-09", "fb-10", "digest"]);
  assert.deepEqual([...asked.slice(0, 9)].sort(), ["fb-01", "fb-02", "fb-03", "fb-03", "fb-04", "fb-05", "fb-06", "fb-07", "fb-08"]);
  const { first, third } = run.result as { first: AgentWorkflowRunOutput; third: AgentWorkflowRunOutput };
  assert.deepEqual(itemRuns(first).map((child) => [child.index, child.status]), [
    [0, "succeeded"], [1, "succeeded"], [2, "waiting"], [3, "succeeded"], [4, "succeeded"], [5, "failed"], [6, "waiting"], [7, "succeeded"]
  ]);
  assert.equal(third.status, "succeeded");
});

test("step 5: the saved file holds the input and the latest checkpoint, written whole", async () => {
  await withTempDir(async (dir) => {
    const items = await readFeedback();
    await withModel(12, async () => {
      const waiting = await startNight(dir, items, escalationTools([]));
      assert.equal(readSaved(dir).checkpoint.phase, "waiting");
      assert.deepEqual(readSaved(dir).input, { input: { items } });
      const approvals = Object.fromEntries(pendingEscalations(items, waiting).map((request) =>
        [request.approvalId, onCall(request.input as never)]));
      const done = await resumeNight(dir, escalationTools([]), approvals);
      assert.equal(done.status, "succeeded");
    });
    assert.equal(readSaved(dir).checkpoint.phase, "finished", "the resume saves its checkpoints too");
    assert.equal(existsSync(join(dir, "checkpoint.json.tmp")), false, "no temporary file is left");
    assert.ok(JSON.parse(readFileSync(join(dir, "checkpoint.json"), "utf8")).input.metadata.workflowApprovals);
  });
});

test("steps 1 to 4: a run the vendor fails stops with the run's own error, before any output is read", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const vendor = /^Error: The workflow run failed: .*Model provider openai:gpt-6-luna failed: 503 .*overloaded/;
  await assert.rejects(withModel(1, () => step1(), { failFirst: ["fb-03"] }), (error) => vendor.test(String(error)));
  for (const step of [step2, step3, step4] as (() => Promise<unknown>)[]) {
    await assert.rejects(withModel(12, step, { failAlways: ["fb-01"] }), (error) => vendor.test(String(error)));
  }
  assert.equal(log.mock.callCount(), 0, "nothing is printed from a failed run's output");
});

test("step 5: a resume the vendor fails again stops with the vendor's error", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await assert.rejects(
    withModel(13, () => withTempDir((dir) => step5(dir)), { failAlways: ["fb-06"] }),
    /^Error: The workflow run failed: Map step summaries failed at item 5 .*503/
  );
  assert.equal(log.mock.calls.length, 2, "the first run's error and the saved checkpoint, then the resume's error");
});

test("step 5: a night with no failure, the usual real-model result, prints only what happened", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withModel(12, () => withTempDir((dir) => step5(dir)));
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "waiting: no item failed",
    "saved: the waiting checkpoint of round 1",
    "waiting after resume",
    "  kept: fb-01, fb-02, fb-04, fb-05, fb-06, fb-08, fb-09, fb-10",
    "  resumed: fb-03, fb-07",
    "succeeded after the on-call decisions: incident fb-03, incident fb-07, paged fb-03"
  ]);
});

test("step 4: a night with no urgent item finishes without waiting, and the resume returns its output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withModel(12, step4, { noneUrgent: true });
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "succeeded: 10 of 10 items done, 0 wait",
    "succeeded: ",
    "10 items: 3 positive, 2 neutral, 5 negative; urgent: none"
  ]);
  assert.ok(isDigestRequest(requests.at(-1)!.view), "the resume from the finished checkpoint asked the model nothing");
});
