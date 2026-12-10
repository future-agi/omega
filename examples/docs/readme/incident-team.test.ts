// README flagship: a team investigates an incident, your check rejects its first answer, and the
// society tree grows a helper team whose goal carries the rejection. The run is accepted only when
// the check passes on the helper's answer and on the merged result. Without the check, the wrong
// answer comes back; with no depth left, or no time left, the tree fails instead of guessing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSocietyTree, type RunSocietyTreeOptions } from "@omega/core";
import { run, story } from "./incident-team-output.ts";
import { createMembers, createPlanner, lastUserText, plan, work } from "./incident-team-replies.ts";
import { FIRST_500, LOGS, check, main, team } from "./incident-team.ts";

const GOAL = "Find why checkout returns 500 since 14:05";
const REASON = '"14:05:40 db pool 97/100 connections in use" is after the first 500';
const DEPLOY = "14:04:51 deploy d-4812 set PAYMENT_TIMEOUT_MS=0";

const EXPECTED = [
  "goal: Find why checkout returns 500 since 14:05",
  "team: sre (logs), reviewer (cause), dev (fix)",
  "  answer: the database ran out of connections",
  `  your check: rejected, ${REASON}`,
  "helper team, told why: sre (logs), reviewer (cause), dev (fix)",
  "  answer: deploy d-4812 set the payment timeout to 0 ms",
  "  your check: passed, and again on the merged result",
  "accepted: deploy d-4812 set the payment timeout to 0 ms",
  `  evidence: "${DEPLOY}"`,
  "  fix: revert d-4812",
  "limits: 1 of 1 helper levels, 11 model calls, finished inside the deadline"
];

type Tree = Awaited<ReturnType<typeof main>>;
const verdicts = (tree: Tree) => tree.events
  .filter((event) => event.metadata?.kind === "verify")
  .map((event) => [event.nodeId === tree.rootNode.id ? "root" : "helper", event.metadata?.phase, event.metadata?.verifiedOk, event.metadata?.reason]);
const grown = (tree: Tree) => tree.events.filter((event) => event.kind === "agent.society.expanded");

/** The same call as main() in incident-team.ts, with the depth and the options open for the counterfactuals. */
async function mirror(depthRemaining: number, options: Partial<RunSocietyTreeOptions>) {
  const planner = createPlanner();
  const members = createMembers();
  const tree = await runSocietyTree(
    { goal: GOAL, successCriteria: [GOAL], budget: { steps: 6, depthRemaining }, authorityScope: [] }, team, {}, {
      ...options,
      runtimeOptions: { decompositionProvider: planner, workerProvider: members, maxPeerRounds: 0, roleSource: "fixed" }
    });
  return { tree, planner, members, lines: story(tree, planner.requests.length + members.requests.length) };
}

test("the README run: rejected, a helper team told why, accepted only on the check", async () => {
  const { tree, planner, members, lines } = await run();
  assert.deepEqual(lines, EXPECTED);

  assert.equal(tree.rootResult.succeeded, true);
  assert.equal(tree.rootResult.terminationReason, "succeeded");
  assert.deepEqual(tree.metrics, { totalNodes: 2, maxDepthReached: 1, totalEscalations: 0 });
  // Your check ran three times: on the team's answer, on the helper's, and on the merged result.
  assert.deepEqual(verdicts(tree), [
    ["root", "node-output", false, REASON],
    ["helper", "node-output", true, ""],
    ["root", "post-merge", true, ""]
  ]);
  // The rejection grew exactly one helper team, and its goal carries the check's reason.
  const [helper, ...more] = grown(tree);
  assert.equal(more.length, 0);
  assert.equal(helper?.metadata?.growth, "add-verifier");
  assert.equal(helper?.metadata?.trigger, "grow-on-struggle");
  assert.equal(helper?.metadata?.parentId, tree.rootNode.id);
  const helperGoal = `Resolve the unmet goal (the team struggled — verification failed: ${REASON}): ${GOAL}`;
  assert.equal(helper?.metadata?.goal, helperGoal);
  assert.equal(tree.rootNode.subSocieties[0]?.charter.budget.depthRemaining, 1);
  assert.equal(tree.rootNode.subSocieties[0]?.charter.budget.steps, 3, "the helper gets half the step budget");

  // One plan per team, each for that team's goal; three members' turns per team.
  const planned = planner.requests.map((request) => /^Society goal: (.*)$/m.exec(lastUserText(request))?.[1]);
  assert.deepEqual(planned, [GOAL, helperGoal]);
  // The team is described in its own words, not the roles', so the root asks the model once per role who fits
  // (3 calls); the helper team's bids stay local. Then three members' turns per team.
  const bids = members.requests.filter((request) => lastUserText(request).includes("Score every candidate"));
  assert.equal(bids.length, 3);
  assert.equal(members.requests.length - bids.length, 6);

  // The rejected draft stays in the merged result; the accepted answer is the last one in it.
  const causes = [...tree.rootResult.mergedArtifact.matchAll(/^CAUSE (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(causes, ["the database ran out of connections", "deploy d-4812 set the payment timeout to 0 ms"]);
});

test("the reason reached the helper's member through the runtime, with the logs its teammate handed over", async () => {
  const { members } = await run();
  const asked = members.requests.map(lastUserText).filter((text) => text.startsWith("Name the cause"));
  assert.equal(asked.length, 2);
  const [first, second] = asked as [string, string];
  // Both members were handed the log lines by the runtime, from the subtask their answer depends on.
  for (const text of asked) {
    assert.match(text, /Prior completed subtask artifacts:/);
    assert.ok(LOGS.every((line) => text.includes(line)));
  }
  // Only the helper's member was told why the first answer failed.
  assert.doesNotMatch(first.split("\n")[0]!, /verification failed/);
  assert.ok(second.split("\n")[0]!.includes(`verification failed: ${REASON}`));
});

test("the check: a quote must be a real log line, from before the first 500; the latest answer counts", async () => {
  assert.equal(FIRST_500, "14:05:02");
  assert.deepEqual(await check({ artifact: 'CAUSE the database\nQUOTE "14:05:01 db pool 100/100 connections in use"' }), {
    ok: false, reason: '"14:05:01 db pool 100/100 connections in use" is not in the logs'
  });
  assert.deepEqual(await check({ artifact: `QUOTE "${LOGS[4]}"` }), { ok: false, reason: REASON });
  assert.deepEqual(await check({ artifact: `QUOTE "${LOGS[2]}"` }), {
    ok: false, reason: `"${LOGS[2]}" is after the first 500`
  });
  assert.deepEqual(await check({ artifact: `QUOTE "${DEPLOY}"` }), { ok: true });
  assert.deepEqual(await check({ artifact: "CAUSE a hunch" }), { ok: false, reason: '"" is not in the logs' });
  // The merged result holds both answers; the check judges the latest.
  assert.deepEqual(await check({ artifact: `QUOTE "${LOGS[4]}"\n---\nQUOTE "${DEPLOY}"` }), { ok: true });
  assert.deepEqual(await check({ artifact: `QUOTE "${DEPLOY}"\n---\nQUOTE "${LOGS[4]}"` }), { ok: false, reason: REASON });
});

test("the scripted members answer from what they were handed, not from a call counter", () => {
  const handed = `Prior completed subtask artifacts:\n${LOGS.join("\n")}`;
  const objective = plan(GOAL).subtasks[1]!.objective;
  assert.equal(work(objective, handed), `CAUSE the database ran out of connections\nQUOTE "${LOGS[4]}"`);
  assert.equal(work(`${objective} (verification failed: ${REASON})`, handed), `CAUSE deploy d-4812 set the payment timeout to 0 ms\nQUOTE "${DEPLOY}"`);
  assert.equal(work("Write the fix for that cause", "CAUSE deploy d-4812 set the payment timeout to 0 ms"), "FIX revert d-4812");
});

test("the test's mirror of main() makes the same run, so the counterfactuals below are about the README code", async () => {
  assert.deepEqual((await mirror(2, { verifyNode: check, maxWallClockMs: 60_000 })).lines, EXPECTED);
});

test("without your check, the team's first answer comes back as the result", async () => {
  const { tree, lines } = await mirror(2, { maxWallClockMs: 60_000 });
  assert.equal(tree.rootResult.succeeded, true);
  assert.equal(tree.metrics.totalNodes, 1, "nothing rejected it, so no helper grew");
  assert.deepEqual(verdicts(tree), []);
  assert.ok(lines.includes("accepted: the database ran out of connections"));
});

test("with no depth left to grow, the rejection stands: the tree fails instead of answering", async () => {
  const { tree, planner, lines } = await mirror(1, { verifyNode: check, maxWallClockMs: 60_000 });
  assert.equal(tree.rootResult.succeeded, false);
  assert.equal(tree.rootResult.terminationReason, "failed");
  assert.equal(tree.metrics.totalNodes, 1);
  assert.deepEqual(grown(tree), []);
  assert.deepEqual(verdicts(tree), [["root", "node-output", false, REASON]]);
  assert.equal(planner.requests.length, 1);
  assert.ok(lines.includes("not accepted: failed"));
});

test("one deadline covers the whole tree: a spent one stops it before any model call", async () => {
  const { tree, planner, members } = await mirror(2, { verifyNode: check, maxWallClockMs: 0 });
  assert.equal(tree.rootResult.succeeded, false);
  assert.match(tree.rootResult.terminationReason, /maxWallClockMs:0/);
  assert.equal(planner.requests.length + members.requests.length, 0);
});
