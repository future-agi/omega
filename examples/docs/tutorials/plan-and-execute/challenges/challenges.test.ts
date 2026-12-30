// The solutions to the challenges of "Plan, execute and check", run against the tutorial's
// scripted replies: no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { lastUserText, withRoutedReplay } from "@future-agi/omega-core/testing";
import { GOAL } from "../01-fixed-plan.ts";
import { PLAN } from "../04-split-the-work.ts";
import { FEATURES, FIXES_DRAFT, MISSING_420, replies, SECTIONS } from "../replies.ts";
import { main as planFirst } from "./01-plan-first.ts";
import { main as review, reviewer } from "./02-independent-reviewer.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

test("challenge 1: the tree plans before any draft; the sections run one at a time", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(
    MODELS.openai,
    replies({ retry: MISSING_420 }),
    () => planFirst()
  );
  assert.deepEqual(lines(log), [
    "plan: children=2/2 concurrency=1 parallel=false",
    "decompose: children=2",
    "compose_certify: verdict=pass",
    `verified ${GOAL} (split before any draft)`,
    `  verified ${SECTIONS[0]}`,
    `  verified ${SECTIONS[1]}`,
    `${FEATURES}\n${FIXES_DRAFT}`
  ]);
  assert.equal(result.verified, true);
  assert.equal(result.root.attempts, 0, "the whole release was never drafted");
  assert.ok(lastUserText(requests[0]!.view).startsWith(PLAN), "the first model call is the plan");
  assert.equal(requests.length, 5, "the plan, then two calls per section");
  // One at a time: the first section's answer came before the second section's first call.
  assert.deepEqual(requests.slice(1).map((request) => request.view.toolResults.length), [0, 1, 0, 1]);
  assert.deepEqual(result.nodes.slice(1).map((child) => child.fanOut?.independent), [false, false]);
});

test("challenge 2: an independent reviewer allows every verdict an executed check backs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(
    MODELS.openai,
    replies({ retry: MISSING_420 }),
    () => review()
  );
  assert.deepEqual(lines(log).slice(-2), ["reviewer allow: 5 verdict(s)", "verified=true"]);
  const judged = result.lifecycleEvents!.filter((event) => event.kind === "completed");
  assert.equal(judged.length, 5, "two failed drafts, two sections, and the joined notes");
});

test("challenge 2: a reviewer from the writer's own lineage is skipped, and the tree fails closed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(
    MODELS.openai,
    replies({ retry: MISSING_420 }),
    () => review(undefined, reviewer(["docs-team"]))
  );
  assert.deepEqual(lines(log), [
    "certify: verdict=fail kind=execute",
    "abandon: organ gate denied at verdict",
    "reviewer skipped (producer-lineage-conflict): 1 verdict(s)",
    "verified=false"
  ]);
  assert.equal(result.verified, false);
  assert.equal(requests.length, 2, "no retry and no split after a denied verdict");
  assert.match(String(result.root.evidence), /gate producer lineage overlaps node producer "writer"/);
});

test("challenge 2: the reviewer denies a verdict no executed check backs", async () => {
  const gate = reviewer();
  const node = { id: "n1", goal: GOAL, depth: 0, status: "solving", attempts: 1, childIds: [] } as const;
  const context = (certificateKind: "execute" | "anchor") => ({
    version: 1,
    runId: "r",
    point: "verdict",
    node,
    tree: { id: "t", rootNodeId: "n1", nodes: [node] },
    certificate: { verdict: "pass", evidence: "looks right", certificateKind }
  }) as unknown as Parameters<typeof gate.invoke>[0];
  const decision = async (kind: "execute" | "anchor") => {
    const result = await gate.invoke(context(kind));
    const effect = result ? result.effects[0] : undefined;
    return effect?.kind === "gate" ? effect.decision : undefined;
  };
  assert.equal(await decision("execute"), "allow");
  assert.equal(await decision("anchor"), "deny");
});
