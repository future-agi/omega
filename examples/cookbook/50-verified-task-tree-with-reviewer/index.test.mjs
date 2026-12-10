// Keyless test for cookbook 50. Run: node --test examples/cookbook/50-verified-task-tree-with-reviewer/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ORGAN_HOOK_CONTRACT_VERSION, runVerifiedTaskTree } from "@omega/core";
import { ORDER_TOTAL, ROOT_GOAL, createEstimatorModel, createOrgans, createPorts, priceOrder } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

/** Ports whose solve() also records every attempt's goal and feedback. */
function spiedPorts() {
  const ports = createPorts({ estimator: createEstimatorModel() });
  const attempts = [];
  const solve = ports.solve;
  ports.solve = async (node, context) => {
    attempts.push({ goal: node.goal, feedback: context.feedback });
    return solve(node, context);
  };
  return { ports, attempts };
}

const byGoal = (result) => Object.fromEntries(result.nodes.map((node) => [node.goal, node]));

test("a wrong estimate is never accepted: the tree decomposes and verifies the total by composition", async () => {
  const { ports, attempts } = spiedPorts();
  const auditLog = [];
  const { result, events } = await priceOrder({ ports, hooks: createOrgans({ auditLog }) });

  assert.equal(result.verified, true);
  assert.equal(result.root.output, ORDER_TOTAL);
  assert.equal(ORDER_TOTAL, 106.5);
  assert.equal(result.root.status, "verified");
  assert.equal(result.root.evidence, "order total recomputed = 106.50; got 106.5");

  const nodes = byGoal(result);
  assert.deepEqual(Object.keys(nodes), [ROOT_GOAL, "3 x widget", "4 x gadget", "1 x gizmo"]);
  assert.deepEqual(result.nodes.map((node) => [node.status, node.output, node.attempts]), [
    ["verified", 106.5, 2],
    ["verified", 37.5, 1],
    ["verified", 29, 2],
    ["verified", 40, 1]
  ]);
  assert.ok(result.nodes.slice(1).every((leaf) => leaf.parentId === result.root.id && leaf.producer.id === "line-pricer"));

  // Two failed root certificates, then decomposition; the root is verified by composition, last.
  const kinds = events.map((event) => `${event.kind}${event.nodeId === result.root.id ? ":root" : ""}`);
  assert.deepEqual(kinds.filter((kind) => kind.endsWith(":root")), [
    "enter:root", "certify:root", "certify:root", "decompose_decided:root", "decompose:root", "dispatch:root", "compose_certify:root", "verified:root"
  ]);
  assert.equal(events.at(-1).detail, "by composition");

  // The estimator was asked twice; the second ask carried the executed certificate's evidence.
  assert.equal(ports.estimator.calls, 2);
  assert.match(ports.estimator.requests[1].messages.at(-1).content, /Your previous answer was rejected: order total recomputed = 106\.50; got 96\.5$/);

  // The coach's advice reached the gadget line's second attempt, next to the certificate evidence.
  const gadget = attempts.filter((attempt) => attempt.goal === "4 x gadget");
  assert.equal(gadget.length, 2);
  assert.equal(gadget[0].feedback, undefined);
  assert.equal(gadget[1].feedback, "4 x gadget @ 7.25 recomputed = 29.00; got 28\nRe-read unit prices from the live catalog; the cache is stale.");

  // The audit organ saw every post-solve and verdict, and `complete` exactly once, on the root.
  assert.equal(auditLog.filter((line) => line.startsWith("complete ")).length, 1);
  assert.equal(auditLog.at(-1), `complete ${ROOT_GOAL}`);
  assert.equal(auditLog.filter((line) => line.startsWith("verdict ")).length, 7);
});

test("the advise organ is what fixed the stale price: without the coach the tree fails closed", async () => {
  const [audit, , reviewer] = createOrgans();
  const { result } = await priceOrder({ hooks: [audit, reviewer] });
  assert.equal(result.verified, false);
  assert.equal(result.reason, "root unverified");
  assert.equal(result.root.status, "abandoned");
  const gadget = byGoal(result)["4 x gadget"];
  assert.equal(gadget.status, "abandoned");
  assert.equal(gadget.output, 28, "still priced from the stale cache");
});

test("a reviewer from the solver's own lineage is refused, and the tree fails closed at the first verdict", async () => {
  const { ports } = spiedPorts();
  const { result } = await priceOrder({ ports, hooks: createOrgans({ reviewerLineage: ["team-pricing"] }) });
  assert.equal(result.verified, false);
  assert.equal(result.nodes.length, 1, "nothing was decomposed");
  assert.equal(ports.estimator.calls, 1);
  // The node's evidence is the certificate plus every organ's evidence at the denied point.
  assert.equal(result.root.evidence, 'order total recomputed = 106.50; got 96.5\norgan gate denied at verdict: audited n1 at verdict; gate producer lineage overlaps node producer "estimator"');
  const skipped = result.lifecycleEvents.find((event) => event.organId === "reviewer");
  assert.equal(skipped.kind, "skipped");
  assert.equal(skipped.reason, "producer-lineage-conflict");
});

test("the reviewer denies a `pass` that no executed check backs; without the reviewer, the wrong total is accepted", async () => {
  // A certifier that only attests (certificateKind "anchor") and says pass to the wrong first estimate, $96.50.
  const attestingPorts = () => {
    const ports = createPorts({ estimator: createEstimatorModel() });
    ports.certify = async () => ({ verdict: "pass", evidence: "the estimator sounded confident", certificateKind: "anchor" });
    return ports;
  };

  const reviewed = await priceOrder({ ports: attestingPorts() });
  assert.equal(reviewed.result.verified, false);
  assert.equal(reviewed.result.root.status, "abandoned");
  assert.equal(reviewed.result.nodes.length, 1, "a gate denial at verdict fails the node closed; nothing is decomposed");
  assert.match(reviewed.result.root.evidence, /^the estimator sounded confident\norgan gate denied at verdict: .*no executed check behind this verdict/);
  const verdicts = reviewed.result.lifecycleEvents.filter((event) => event.organId === "reviewer" && event.kind === "completed");
  assert.deepEqual(verdicts.map((event) => event.effects.map((effect) => effect.decision)), [["deny"]]);

  const [audit, coach] = createOrgans();
  const unreviewed = await priceOrder({ ports: attestingPorts(), hooks: [audit, coach] });
  assert.equal(unreviewed.result.verified, true);
  assert.equal(unreviewed.result.root.output, 96.5, "the wrong estimate passes when nothing checks the certificate kind");
});

test("lifecycle events name the organ, its mode and the point; the mode caps what an organ can do", async () => {
  const { result } = await priceOrder();
  const events = result.lifecycleEvents;
  assert.ok(events.every((event) => typeof event.organId === "string" && !("hookId" in event)));
  assert.deepEqual([...new Set(events.map((event) => `${event.organId}:${event.mode}`))].sort(), ["audit:observe", "coach:advise", "reviewer:gate"]);
  const coachAdvice = events.filter((event) => event.organId === "coach" && event.kind === "completed" && event.effects.length > 0);
  assert.deepEqual(coachAdvice.map((event) => [event.point, event.nodeGoal]), [["verdict", "4 x gadget"]]);

  // An observe organ that tries to deny is recorded as a failure and cannot block the tree.
  const sneaky = { version: ORGAN_HOOK_CONTRACT_VERSION, id: "sneaky", mode: "observe", points: ["verdict"], producer: { id: "sneaky", lineage: ["x"] }, invoke: () => ({ effects: [{ kind: "gate", decision: "deny", evidence: "no" }] }) };
  const withSneaky = await priceOrder({ hooks: [...createOrgans(), sneaky] });
  assert.equal(withSneaky.result.verified, true);
  const failed = withSneaky.result.lifecycleEvents.find((event) => event.organId === "sneaky" && event.kind !== "activated");
  assert.equal(failed.kind, "failed");
  assert.equal(failed.evidence, "observe hook returned illegal gate effect");
});

test("hooks receive a frozen copy of the node: a write fails inside the hook and changes nothing", async () => {
  const vandal = {
    version: ORGAN_HOOK_CONTRACT_VERSION, id: "vandal", mode: "observe", points: ["verdict"], producer: { id: "vandal", lineage: ["x"] },
    invoke: (ctx) => {
      ctx.node.evidence = "";
      return { effects: [] };
    }
  };
  const { result } = await priceOrder({ hooks: [vandal, ...createOrgans()] });
  assert.equal(result.verified, true, "the reviewer still saw the real evidence");
  assert.equal(result.root.evidence, "order total recomputed = 106.50; got 106.5");
  const failures = result.lifecycleEvents.filter((event) => event.organId === "vandal");
  assert.ok(failures.every((event) => event.kind === "activated" || (event.kind === "failed" && event.reason === "hook-failure")));
  assert.match(failures.find((event) => event.kind === "failed").evidence, /read only property 'evidence'/);
});

test("malformed or misplaced organs are rejected before any work runs", async () => {
  const { ports } = spiedPorts();
  const options = { solve: ports.solve, certify: ports.certify, decompose: ports.decompose };
  await assert.rejects(runVerifiedTaskTree(ROOT_GOAL, { ...options, hooks: [{ id: "x" }] }), (error) => {
    assert.equal(error.name, "TypeError");
    assert.match(error.message, /^invalid organ hook "x": unsupported organ hook version: undefined; organ mode must be one of observe, advise, gate/);
    return true;
  });
  const [, , reviewer] = createOrgans();
  await assert.rejects(runVerifiedTaskTree(ROOT_GOAL, { ...options, hooks: [{ ...reviewer, points: ["pre-solve"] }] }), /gate hooks are only legal at certify\/verdict, got: pre-solve/);
  assert.equal(ports.estimator.calls, 0);
});

test("an unverifiable node is never passed: an insufficient certificate at max depth abandons it", async () => {
  const events = [];
  const result = await runVerifiedTaskTree("Estimate next quarter's demand", {
    solve: async () => ({ output: "about 400 units" }),
    certify: async () => ({ verdict: "insufficient", evidence: "no data to check a forecast against", certificateKind: "none" }),
    decompose: async () => ({ subgoals: [] }),
    maxDepth: 0,
    onEvent: (event) => events.push(event)
  });
  assert.equal(result.verified, false);
  assert.equal(result.root.status, "abandoned");
  assert.equal(result.root.attempts, 1);
  assert.equal(events.at(-1).detail, "certificate INSUFFICIENT (none) at max depth — no usable certificate (fail-closed)");
});

test("node examples/cookbook/50-verified-task-tree-with-reviewer/index.mjs prints the verified tree", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^decompose +PO-7 total +children=3$/m);
  assert.match(child.stdout, /^certify +4 x gadget +verdict=fail kind=execute$/m);
  assert.match(child.stdout, /^verified +PO-7 total +by composition$/m);
  assert.match(child.stdout, /^verified=true total=106\.5 \(order total recomputed = 106\.50; got 106\.5\)$/m);
  assert.match(child.stdout, /^reviewer judged 7 verdicts; audit saw 14 lifecycle points$/m);
});
