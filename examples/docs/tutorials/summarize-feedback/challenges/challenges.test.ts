// The Challenges of "Summarize a week of feedback": each solution runs keyless against recorded
// OpenAI replies, and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defineWorkflow, inputStep, mapStep, outputStep, type AgentWorkflowRunOutput } from "@future-agi/omega-core";
import { feedbackApp, readFeedback } from "../01-summarize-one.ts";
import { weeklyDigest, type Digest } from "../03-reduce.ts";
import { isDigestRequest, itemOf, mostInFlight, withModel } from "../replies.ts";
import { main as retryAnItem } from "./01-retry-an-item.ts";
import { main as aMonth } from "./02-a-month.ts";

type Log = { mock: { calls: { arguments: unknown[] }[] } };
const lines = (log: Log) => log.mock.calls.map((c) => String(c.arguments[0]));

test("challenge 1: fb-06's 503 is retried inside the batch, so the run waits only for the escalations", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  // Ten items, fb-03's repair turn and fb-06's retry; the digest waits behind the escalations.
  const { result, requests } = await withModel(12, retryAnItem, { failFirst: ["fb-06"] });
  assert.deepEqual(lines(log), ["waiting: summaries[2]/escalate/on-call, summaries[6]/escalate/on-call"]);
  const run = result as AgentWorkflowRunOutput;
  assert.equal(run.status, "waiting", "no item failed");
  assert.equal(requests.filter((request) => itemOf(request.view) === "fb-06").length, 2, "fb-06 was asked twice");
  assert.equal(run.steps.filter((step) => step.status === "failed").length, 0);
});

test("challenge 2: a map over weeks runs the weekly digest workflow, map step and all, once per week", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  // Ten items, fb-03's repair turn, and one digest per week.
  const { result, requests } = await withModel(13, aMonth);
  assert.deepEqual(lines(log), [
    "week 1: 5 items: 2 positive, 0 neutral, 3 negative; urgent: fb-03",
    "week 2: 5 items: 1 positive, 2 neutral, 2 negative; urgent: fb-07"
  ]);
  const digests = requests.filter((request) => isDigestRequest(request.view));
  assert.equal(digests.length, 2);
  assert.match(digests[0]!.view.messages[0]!.text, /"fb-05"/);
  assert.doesNotMatch(digests[0]!.view.messages[0]!.text, /"fb-06"/, "week 1's digest sees only week 1");
  const weeks = (result as AgentWorkflowRunOutput).output as Digest[];
  assert.deepEqual(weeks.map((week) => week.summaries.map((item) => item.id)), [
    ["fb-01", "fb-02", "fb-03", "fb-04", "fb-05"],
    ["fb-06", "fb-07", "fb-08", "fb-09", "fb-10"]
  ]);
  assert.equal(weeks[1]!.digest, "5 items this week [fb-06, fb-07, fb-08, fb-09, fb-10].");
});

test("challenge 2: one week at a time keeps three model calls in flight at most; two at once make six", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withModel(13, () => mostInFlight(aMonth));
  assert.equal(result.most, 3, "maxConcurrency: 1 on the weeks, and 3 on each week's items");

  const bothWeeks = defineWorkflow({
    name: "Two weeks at once",
    steps: [
      inputStep(),
      mapStep("weeks", weeklyDigest(), { inputFrom: "input.weeks", maxConcurrency: 2 }),
      outputStep("result", { inputFrom: "nodes.weeks" })
    ]
  });
  const items = await readFeedback();
  const weeks = [{ items: items.slice(0, 5) }, { items: items.slice(5) }];
  const run = () => feedbackApp().runWorkflow(bothWeeks, { weeks });
  const { result: atOnce } = await withModel(13, () => mostInFlight(run));
  assert.equal(atOnce.most, 6, "the page's figure for two weeks at once");
});

test("challenge 2: a month the vendor fails stops with the run's own error", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await assert.rejects(
    withModel(13, aMonth, { failAlways: ["fb-01"] }),
    /^Error: The workflow run failed: Map step weeks failed at item 0 .*503/
  );
  assert.equal(log.mock.callCount(), 0);
});
