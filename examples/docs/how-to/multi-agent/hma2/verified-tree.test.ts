// "Verify a task tree": a wrong estimate is never accepted; the tree splits the order, verifies
// each line and the total they add up to; and the reviewer gate refuses verdicts that no executed
// check backs, or that come from the producer's own lineage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTaskLifecycleRunner, runVerifiedTaskTree, type OrganHook } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./verified-tree-output.ts";
import { rateLimited, rightFirstTime, wrongTwice } from "./verified-tree-replies.ts";
import {
  GOAL,
  certify,
  compose,
  decompose,
  main,
  reviewOnce,
  reviewer,
  solve
} from "./verified-tree.ts";

const EXPECTED_LOG = [
  "certify PO-7: verdict=fail kind=execute",
  "certify PO-7: verdict=fail kind=execute",
  "decompose PO-7: children=3",
  "certify 3 x widget: verdict=pass kind=execute",
  "certify 4 x gadget: verdict=pass kind=execute",
  "certify 1 x gizmo: verdict=pass kind=execute",
  "verified 3 x widget",
  "verified 4 x gadget",
  "verified 1 x gizmo",
  "compose_certify PO-7: verdict=pass",
  "verified PO-7: by composition",
  "verified=true total=106.5"
];

const tree = (overrides: Partial<Parameters<typeof runVerifiedTaskTree>[1]> = {}) =>
  runVerifiedTaskTree(GOAL, {
    solve, certify, decompose, compose, hooks: [reviewer], maxAttemptsPerNode: 2, maxDepth: 1,
    ...overrides
  });

test("steps 1 and 2: a line is priced in code, and the certificate recomputes it", async () => {
  const node = { id: "n2", goal: "4 x gadget", depth: 1, status: "solving" as const, attempts: 1, childIds: [] };
  const solved = await solve(node, { siblings: [] });
  assert.equal(solved.output, 29);
  assert.deepEqual(await certify({ ...node, output: 29 }), {
    verdict: "pass", evidence: "recomputed 29.00; got 29", certificateKind: "execute"
  });
  assert.equal((await certify({ ...node, output: 28 })).verdict, "fail");
});

test("check that it works: two wrong estimates, then the order is verified line by line", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: wrongTwice }, main);

  assert.equal(result.verified, true);
  assert.equal(result.root.output, 106.5);
  assert.equal(result.root.attempts, 2);
  assert.equal(result.root.evidence, "recomputed 106.50; got 106.5");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED_LOG);
  // The second ask carried the executed check's evidence, not a vague "try again".
  assert.equal(
    requests[1]!.view.messages[0]!.text,
    `${GOAL}\nYour last answer was rejected: recomputed 106.50; got 96.5`
  );
  // The reviewer judged every verdict: two failed estimates, three lines and the composed total.
  const judged = result.lifecycleEvents!.filter((e) => e.organId === "reviewer" && e.kind === "completed");
  assert.equal(judged.length, 6);
  assert.ok(judged.every((e) => e.effects?.[0]?.kind === "gate" && e.effects[0].decision === "allow"));
});

test("a right first answer verifies the root at once and splits nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: rightFirstTime }, () => tree());
  assert.equal(result.verified, true);
  assert.equal(result.nodes.length, 1);
});

test("the reviewer denies a pass that no executed check backs; without it, the wrong total wins", async () => {
  const attesting: typeof certify = async () => ({
    verdict: "pass", evidence: "the estimator sounded sure", certificateKind: "anchor"
  });
  const reviewed = await withReplay({ exchanges: wrongTwice.slice(0, 1) }, () =>
    tree({ certify: attesting })
  );
  assert.equal(reviewed.result.verified, false);
  assert.equal(reviewed.result.root.status, "abandoned");
  assert.equal(reviewed.result.nodes.length, 1, "a denied verdict fails the node: no retry, no split");
  assert.match(String(reviewed.result.root.evidence), /no executed check behind this verdict/);

  const unreviewed = await withReplay({ exchanges: wrongTwice.slice(0, 1) }, () =>
    tree({ certify: attesting, hooks: [] })
  );
  assert.equal(unreviewed.result.verified, true);
  assert.equal(unreviewed.result.root.output, 96.5, "the wrong estimate is accepted");
});

test("a reviewer from the producer's own lineage is skipped, and the tree fails closed", async () => {
  const sameTeam: OrganHook = { ...reviewer, producer: { id: "reviewer", lineage: ["sales"] } };
  const { result } = await withReplay({ exchanges: wrongTwice.slice(0, 1) }, () =>
    tree({ hooks: [sameTeam] })
  );
  assert.equal(result.verified, false);
  const skipped = result.lifecycleEvents!.find((event) => event.organId === "reviewer");
  assert.equal(skipped?.kind, "skipped");
  assert.equal(skipped?.reason, "producer-lineage-conflict");
});

test("an organ that is malformed or gates at the wrong point is rejected before any work", async () => {
  let solves = 0;
  const counting: typeof solve = async (node, context) => {
    solves += 1;
    return solve(node, context);
  };
  const early = { ...reviewer, points: ["pre-solve"] } as OrganHook;
  await assert.rejects(tree({ solve: counting, hooks: [early] }), {
    name: "TypeError",
    message: 'invalid organ hook "reviewer": gate hooks are only legal at certify/verdict, got: pre-solve'
  });
  assert.equal(solves, 0);
});

test("a gate over its budget denies: past timeoutMs, or after maxInvocations", async () => {
  const node = { id: "n1", goal: GOAL, depth: 0, status: "solving", attempts: 1, childIds: [] } as const;
  const verdict = (hook: OrganHook) => createTaskLifecycleRunner({ runId: "budget", hooks: [hook] });
  const input = {
    point: "verdict" as const,
    node,
    tree: { id: "t1", rootNodeId: "n1", nodes: [node] },
    certificate: { verdict: "pass" as const, evidence: "recomputed", certificateKind: "execute" as const }
  };

  // A reviewer that takes 50 ms against a 10 ms budget: the verdict is denied, and the event says why.
  const slow: OrganHook = {
    version: reviewer.version,
    id: "slow-reviewer",
    mode: "gate",
    points: ["verdict"],
    producer: { id: "slow-reviewer", lineage: ["audit"] },
    budget: { timeoutMs: 10 },
    invoke: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { effects: [{ kind: "gate", decision: "allow", evidence: "allowed, too late" }] };
    }
  };
  const slowRunner = verdict(slow);
  const timedOut = await slowRunner.invoke(input);
  assert.equal(timedOut.allowed, false);
  const failed = slowRunner.events.find((event) => event.kind === "failed");
  assert.deepEqual([failed?.reason, failed?.budgetReason], ["timeout", "timeout"]);

  // One invocation allowed: the second verdict is denied without running the reviewer.
  const once = verdict({ ...reviewer, budget: { maxInvocations: 1 } });
  assert.equal((await once.invoke(input)).allowed, true);
  assert.equal((await once.invoke(input)).allowed, false);
  assert.equal(once.events.at(-1)?.budgetReason, "invocation-budget-exhausted");
});

test("a solve or certify that throws, such as on a vendor 429, rejects the whole tree", async () => {
  await assert.rejects(
    withReplay({ exchanges: rateLimited }, () => tree()),
    /Rate limit reached/
  );
  const broken: typeof certify = async () => {
    throw new Error("checker unavailable");
  };
  await assert.rejects(
    withReplay({ exchanges: wrongTwice.slice(0, 1) }, () => tree({ certify: broken })),
    /checker unavailable/
  );
});

test("variation: createTaskLifecycleRunner runs the reviewer on one verdict", async () => {
  assert.equal(await reviewOnce("execute"), true);
  assert.equal(await reviewOnce("anchor"), false);
});

test("the output script prints the tree's events and the verified total", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED_LOG);
});
