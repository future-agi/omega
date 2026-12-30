// The research-assistant tutorial's challenge solutions, run like the steps: recorded web and model,
// no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog } from "@future-agi/omega-core";
import { PARTS } from "../02-fan-out.ts";
import { claimTool, verifiedClaims } from "../03-verified-claims.ts";
import { CLAIMS, FINDING_ALTERNATIVES, FINDING_LOCKING, FINDING_WRITERS, MODEL, SKIP_LOCKED, recordedPages, recordedWeb, withRecordedWeb, withSource } from "../recorded.ts";
import { main as thirdPart } from "./01-third-part.ts";
import { TRUSTED_SITES, main as trustedSources, verifyFromTrustedSites } from "./02-trusted-sources.ts";
import { main as approveThePlan, type PlanDecision } from "./03-approve-the-plan.ts";

test("challenge 1: three researchers share one superstep, and the join merges three findings", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const reads: string[] = [];
  const { result: run, requests } = await withRecordedWeb(() => thirdPart(MODEL, recordedWeb(reads)));
  const superstep = Object.fromEntries(run.steps.map((step) => [step.nodeId, step.superstep]));
  assert.deepEqual(superstep, { input: 0, writers: 1, locking: 1, alternatives: 1, findings: 2, final: 3 });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `writers: ${FINDING_WRITERS}`,
    `locking: ${FINDING_LOCKING}`,
    `alternatives: ${FINDING_ALTERNATIVES}`
  ]);
  assert.equal(requests.length, 9, "three model calls per researcher");
  assert.ok(reads.includes(SKIP_LOCKED), "the third researcher read its own source");
});

test("challenge 2: a claim from an untrusted site is rejected even when its quote is on the page", async () => {
  const log = createMemoryEventLog();
  const record = claimTool(log);
  const context = { agent: { id: "locking" } } as Parameters<typeof record.execute>[1];
  const blog = "https://blog.example.com/sqlite-queues";
  await record.execute({ claim: "SQLite retries a locked write for five seconds.", url: blog, quote: "retries a locked write for five seconds" }, context);
  await record.execute({ ...CLAIMS.busyHandler }, context);
  await record.execute({ ...CLAIMS.fiveSeconds }, context);

  const outcomes = await verifyFromTrustedSites(log, recordedPages());
  assert.deepEqual(outcomes.map((o) => [o.decision, o.failed]), [
    ["reject", ["trusted-site"]],
    ["promote", []],
    ["reject", ["quote-on-page"]]
  ]);
  assert.deepEqual(verifiedClaims(log), [withSource(CLAIMS.busyHandler)]);
  assert.ok(!TRUSTED_SITES.includes(new URL(blog).hostname));
});

test("challenge 2: the full run keeps step 3's verdicts, and names the failed check", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withRecordedWeb(() => trustedSources(MODEL, recordedWeb()));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `promote: ${CLAIMS.oneWriter.claim}`,
    `promote: ${CLAIMS.readersAndWriter.claim}`,
    `promote: ${CLAIMS.busyHandler.claim}`,
    `reject: ${CLAIMS.fiveSeconds.claim} (failed: quote-on-page)`
  ]);
});

test("challenge 3: the run waits for the plan's approval, then researches every part", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const shown: (readonly string[])[] = [];
  const decide = async (parts: readonly string[]): Promise<PlanDecision> => {
    shown.push(parts);
    return { approved: true };
  };
  const { result, requests } = await withRecordedWeb(() => approveThePlan(MODEL, recordedWeb(), decide));

  assert.equal(result.waiting.status, "waiting");
  assert.deepEqual(result.waiting.steps.map((step) => step.nodeId), ["input", "plan"], "no researcher ran before the decision");
  assert.deepEqual(shown, [Object.values(PARTS)], "the person was shown the parts");
  const superstep = Object.fromEntries(result.run.steps.map((step) => [step.nodeId, step.superstep]));
  assert.equal(superstep.writers, superstep.locking, "the approved parts are researched in one superstep");
  assert.equal(requests.length, 6, "every model call came after the decision");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "before the decision: waiting",
    "after the decision: succeeded",
    `writers: ${FINDING_WRITERS}`,
    `locking: ${FINDING_LOCKING}`
  ]);
});

test("challenge 3: a declined plan researches nothing and makes no model call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const decline = async (): Promise<PlanDecision> => ({ approved: false, reason: "Ask about Postgres instead." });
  const { result, requests } = await withRecordedWeb(() => approveThePlan(MODEL, recordedWeb(), decline));

  assert.equal(requests.length, 0);
  assert.deepEqual(result.run.steps.map((step) => step.nodeId), ["input", "plan", "plan"]);
  const plan = result.run.steps.at(-1)!.output as { approved: boolean; reason: string };
  assert.deepEqual([plan.approved, plan.reason], [false, "Ask about Postgres instead."], "the decision is recorded");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "before the decision: waiting",
    "after the decision: succeeded",
    "nothing researched: Ask about Postgres instead."
  ]);
});
