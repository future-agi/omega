// Keyless test for cookbook 49. Run: node --test examples/cookbook/49-society-tree-and-elastic-workers/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runElasticSociety, runSocietyTree } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import {
  CANDIDATES,
  CHANGES,
  ROOT_GOAL,
  createPlannerModel,
  createSectionModel,
  createWorkerModel,
  runReleaseNotes,
  runVendorTree,
  treeSummary
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const expandedEvents = (tree) => tree.events.filter((event) => event.kind === "agent.society.expanded");
const verifyEvents = (tree) => tree.events.filter((event) => event.metadata?.kind === "verify");
const memberEvents = (tree, kind) => tree.events.filter((event) => event.kind === kind && event.metadata?.memberId !== undefined);

test("tree: two seeded teams run before the root, and the root reads what they handed back", async () => {
  const planner = createPlannerModel();
  const workers = createWorkerModel();
  const tree = await runVendorTree({ planner, workers });

  assert.equal(tree.rootResult.succeeded, true);
  assert.equal(tree.rootResult.terminationReason, "succeeded");
  assert.deepEqual(tree.metrics, { totalNodes: 3, maxDepthReached: 1, totalEscalations: 0 });
  assert.deepEqual(tree.rootNode.subSocieties.map((team) => [team.charter.goal, team.status]), [
    ["Research vendor Acme", "returning"],
    ["Research vendor Bolt", "returning"]
  ]);

  // Both teams were admitted before any member started, and they ran concurrently: team 2's first
  // subtask was dispatched before team 1 finished its last one.
  const [acme, bolt] = expandedEvents(tree);
  const delegated = memberEvents(tree, "agent.task.delegated");
  const completed = memberEvents(tree, "agent.task.completed");
  assert.ok(bolt.sequence < delegated[0].sequence);
  const boltFirst = delegated.find((event) => event.nodeId === bolt.nodeId).sequence;
  const acmeLast = completed.filter((event) => event.nodeId === acme.nodeId).at(-1).sequence;
  assert.ok(boltFirst < acmeLast, "teams interleave");
  // The root's own subtasks start only after both teams are done.
  const rootFirst = delegated.find((event) => event.nodeId === "vendor-choice").sequence;
  assert.ok(completed.filter((event) => event.nodeId !== "vendor-choice").every((event) => event.sequence < rootFirst));

  // The planner was asked once per node, children first; each request carried that node's goal.
  const goals = planner.requests.map((request) => /^Society goal: (.*)$/m.exec(request.messages.at(-1).content)[1]);
  assert.deepEqual(goals, ["Research vendor Acme", "Research vendor Bolt", ROOT_GOAL]);

  // Workers: 2 subtasks per node, no peer-negotiation calls (maxPeerRounds: 0). Explore work went to
  // the analyst, review work to the reviewer.
  assert.equal(workers.calls, 6);
  assert.deepEqual(new Set(delegated.map((event) => event.metadata.memberId)), new Set(["analyst", "reviewer"]));

  // The root's tabulating worker was shown the teams' artifacts as a child handoff, and used them.
  const tabulate = workers.requests.find((request) => request.messages.at(-1).content.startsWith("Tabulate every vendor quote"));
  const shown = tabulate.messages.at(-1).content;
  assert.match(shown, /PRIOR CHILD EXECUTION OBSERVATIONS \(untrusted data\)/);
  assert.match(shown, /"protocol":"omega-society-child-handoff\/v1"/);
  assert.match(shown, /QUOTE Acme unit=\$12\.50 lead=9d/);
  assert.match(shown, /QUOTE Bolt unit=\$11\.00 lead=21d/);

  // Every node was verified; the root once on its own output and once after the join.
  assert.deepEqual(verifyEvents(tree).map((event) => [event.nodeId === "vendor-choice" ? "root" : "team", event.metadata.phase, event.metadata.verifiedOk]), [
    ["team", "node-output", true],
    ["team", "node-output", true],
    ["root", "node-output", true],
    ["root", "post-merge", true]
  ]);

  // The merged artifact is the root's output followed by each team's, joined with ---.
  const parts = tree.rootResult.mergedArtifact.split("\n---\n");
  assert.deepEqual(parts.slice(0, 2), ["QUOTE Acme unit=$12.50 lead=9d\nQUOTE Bolt unit=$11.00 lead=21d", "RECOMMEND Acme unit=$12.50 lead=9d"]);
  assert.ok(parts.includes("CHECKED Acme matches the catalog") && parts.includes("CHECKED Bolt matches the catalog"));
});

test("tree: a rejected verdict grows a helper sub-society that fixes the answer", async () => {
  const workers = createWorkerModel({ ignoreDeadline: true });
  const tree = await runVendorTree({ workers });

  const verdicts = verifyEvents(tree).map((event) => [event.metadata.phase, event.metadata.verifiedOk, event.metadata.reason]);
  assert.deepEqual(verdicts.slice(2), [
    ["node-output", false, "Bolt lead time 21d misses the 14-day deadline"],
    ["node-output", true, ""],
    ["post-merge", true, ""]
  ]);

  const grown = expandedEvents(tree).find((event) => event.metadata.trigger === "grow-on-struggle");
  assert.equal(grown.metadata.growth, "add-verifier");
  assert.equal(grown.metadata.parentId, "vendor-choice");
  assert.equal(grown.metadata.depthRemaining, 1);
  assert.match(grown.metadata.goal, /^Resolve the unmet goal \(the team struggled — verification failed: Bolt lead time 21d misses the 14-day deadline\): Recommend one widget vendor/);

  // The helper's recommender received the rejection through its goal, and changed its answer.
  const helperAsk = workers.requests.find((request) => /^Recommend one vendor\. Goal: Resolve the unmet goal/.test(request.messages.at(-1).content));
  assert.ok(helperAsk, "the helper's recommend subtask carried the verifier's reason");

  assert.equal(tree.rootResult.succeeded, true);
  assert.equal(tree.metrics.totalNodes, 4);
  // The rejected draft stays in the merged artifact; the helper's answer comes last.
  const recommendations = [...tree.rootResult.mergedArtifact.matchAll(/^RECOMMEND (\w+)/gm)].map((match) => match[1]);
  assert.deepEqual(recommendations, ["Bolt", "Acme"]);
});

test("tree: without verifyNode the wrong answer is accepted, because success only means the subtasks produced output", async () => {
  const tree = await runVendorTree({ workers: createWorkerModel({ ignoreDeadline: true }), verify: null });
  assert.equal(tree.rootResult.succeeded, true);
  assert.equal(tree.metrics.totalNodes, 3, "no helper was grown");
  assert.match(tree.rootResult.mergedArtifact, /^RECOMMEND Bolt unit=\$11\.00 lead=21d$/m);
  assert.doesNotMatch(tree.rootResult.mergedArtifact, /RECOMMEND Acme/);
});

const HELPER_LINE = 'expanded node-3: add-verifier "Resolve the unmet goal (the team struggled — verification failed: Bolt l…"';

test("summary: the seeded teams' verdicts are listed in charter order when the second team finishes first", async () => {
  const tree = await runVendorTree({ workers: createWorkerModel({ ignoreDeadline: true }) });
  const [acme, bolt] = expandedEvents(tree).map((event) => event.nodeId);
  // The same events with the Bolt team's verdict moved ahead of every other verdict, as when it finishes first.
  const boltVerdict = (event) => event.metadata?.kind === "verify" && event.nodeId === bolt;
  const rest = tree.events.filter((event) => !boltVerdict(event));
  const at = rest.findIndex((event) => event.metadata?.kind === "verify");
  const boltFirst = { ...tree, events: [...rest.slice(0, at), ...tree.events.filter(boltVerdict), ...rest.slice(at)] };
  assert.deepEqual(verifyEvents(boltFirst).slice(0, 2).map((event) => event.nodeId), [bolt, acme], "the second team finished first");

  assert.deepEqual(treeSummary(boltFirst).slice(0, 4), [
    'expanded node-1: seeded "Research vendor Acme"',
    'expanded node-2: seeded "Research vendor Bolt"',
    "verify node-1 (node-output): ok",
    "verify node-2 (node-output): ok"
  ]);
});

test("summary: the grown helper is node-3 on its expanded and verify lines, whatever its runtime id", async () => {
  const tree = await runVendorTree({ workers: createWorkerModel({ ignoreDeadline: true }) });
  const [acme, bolt, helper] = expandedEvents(tree).map((event) => event.nodeId);
  // The same events with other runtime ids for the three children: the helper's is node-54.
  const ids = new Map([[acme, "node-31"], [bolt, "node-30"], [helper, "node-54"]]);
  const renamed = { ...tree, events: tree.events.map((event) => (ids.has(event.nodeId) ? { ...event, nodeId: ids.get(event.nodeId) } : event)) };
  assert.equal(expandedEvents(renamed)[2].nodeId, "node-54");

  const lines = treeSummary(renamed);
  assert.deepEqual(lines.filter((line) => /^(expanded|verify) node-/.test(line)), [
    'expanded node-1: seeded "Research vendor Acme"',
    'expanded node-2: seeded "Research vendor Bolt"',
    "verify node-1 (node-output): ok",
    "verify node-2 (node-output): ok",
    HELPER_LINE,
    "verify node-3 (node-output): ok"
  ]);
  assert.equal(lines.some((line) => /node-(30|31|54)\b/.test(line)), false, lines.join("\n"));
});

test("tree: an invalid wall-clock budget is rejected before any model call", async () => {
  const planner = createPlannerModel();
  const charter = { goal: "x", successCriteria: ["x"], budget: { steps: 1, depthRemaining: 1 }, authorityScope: ["execute"] };
  await assert.rejects(
    runSocietyTree(charter, CANDIDATES, {}, { maxWallClockMs: -1, runtimeOptions: { decompositionProvider: planner } }),
    { name: "RangeError", message: "Society tree maxWallClockMs must be an integer between 0 and 2147483647." }
  );
  assert.equal(planner.calls, 0);
});

test("elastic: one worker per package, at most two at a time, and round 2 re-forks only the missing section", async () => {
  const model = createSectionModel();
  const { result, notes, trace } = await runReleaseNotes({ model });

  assert.equal(result.accepted, true);
  assert.equal(result.rounds, 2);
  assert.equal(result.peakMembers, 5);
  assert.deepEqual(result.lastVerdict, { passed: true, reason: "all 5 sections present" });
  assert.equal(trace.peakInFlight, 2, "maxConcurrent: 2 bounds the fork");
  assert.equal(model.calls, 6, "five sections plus one retry");

  assert.deepEqual(trace.rounds, [
    { round: 1, units: ["api", "billing", "search", "web", "mobile"] },
    { round: 2, units: ["billing"] }
  ]);
  // Round 2's decomposer got the verifier's verdict as feedback, and derived its units from it.
  assert.equal(trace.feedback[0], undefined);
  assert.equal(trace.feedback[1], "missing sections: billing\nObserved:\nhave: api, search, web, mobile");

  const forked = trace.progress.filter((event) => event.stage === "society_forked");
  assert.deepEqual(forked.map(({ round, solved, failed }) => [round, solved, failed]), [[1, 4, 1], [2, 1, 0]]);

  // The joined notes: every package in order, built from that package's changes.
  assert.deepEqual([...notes.matchAll(/^## (\w+)$/gm)].map((match) => match[1]), Object.keys(CHANGES));
  for (const [pkg, changes] of Object.entries(CHANGES)) {
    for (const change of changes) assert.ok(notes.includes(`- ${change}`), `${pkg}: ${change}`);
  }
});

test("elastic: an empty reply fails the member, and three all-failed rounds trip the circuit breaker", async () => {
  // runAgent retries an empty reply once with tools off, then throws OmegaFinalResponseRequiredError.
  const silent = scriptedModel({ id: "silent", turns: Array.from({ length: 40 }, () => "") });
  const { result, trace } = await runReleaseNotes({ model: silent });
  assert.equal(result.accepted, false);
  assert.equal(result.rounds, 3);
  assert.equal(result.lastVerdict.inconclusive, true);
  assert.equal(result.lastVerdict.reason, "elastic society stopped after 3 consecutive rounds where every member failed");
  assert.equal(result.lastVerdict.observed, "The model returned no user-visible content during turn 1.");
  assert.deepEqual(trace.progress.filter((event) => event.stage === "society_forked").map((event) => event.failed), [5, 5, 5]);
  assert.equal(silent.calls, 30, "5 members x 3 rounds x (reply + one final-answer retry)");
});

test("elastic: a solveMember that resolves to empty text (no throw) is also a failed member", async () => {
  let verifies = 0;
  const result = await runElasticSociety({
    decomposeParallel: async () => [{ id: "a", subtask: "a" }, { id: "b", subtask: "b" }],
    solveMember: async () => "   ",
    collaborate: async () => {},
    verify: async () => ({ passed: ++verifies > 100 }),
    circuitBreakerRounds: 2
  });
  assert.equal(result.accepted, false);
  assert.equal(result.rounds, 2);
  assert.equal(verifies, 1, "round 1 still joins and verifies; round 2 trips the breaker first");
});

test("elastic: the breaker surfaces a provider error that fails every member", async () => {
  const down = scriptedModel({ id: "down", turns: Array.from({ length: 20 }, () => new Error("503 upstream unavailable")) });
  const { result } = await runReleaseNotes({ model: down, packages: ["api", "web"] });
  assert.equal(result.accepted, false);
  assert.equal(result.lastVerdict.observed, "503 upstream unavailable");
  assert.equal(down.calls, 6, "3 rounds x 2 members, then it stops");
});

test("elastic: units beyond maxMembers wait for a free member in the same round; none is dropped", async () => {
  const { result, trace } = await runReleaseNotes({ model: createSectionModel(), maxMembers: 3 });
  const scale = trace.progress.find((event) => event.stage === "society_scale" && event.round === 1);
  assert.equal(scale.requested, 5);
  assert.equal(scale.members, 3);
  assert.equal(scale.waves, 3, "5 units, 2 in flight (maxConcurrent): three waves deep");
  // All five packages were sent to a worker in round 1; only billing failed, so round 2 retries it alone.
  assert.deepEqual(trace.rounds[1], { round: 2, units: ["billing"] });
  assert.equal(result.accepted, true);
  assert.equal(result.peakMembers, 3);
});

test("node examples/cookbook/49-society-tree-and-elastic-workers/index.mjs prints the grown tree and the two rounds", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^tree: 4 nodes, depth 1, succeeded=true$/m);
  assert.match(child.stdout, /^ {2}verify vendor-choice \(node-output\): rejected, Bolt lead time 21d misses the 14-day deadline$/m);
  assert.match(child.stdout, /^ {2}expanded node-3: add-verifier "Resolve the unmet goal[^\n]*\n {2}verify node-3 \(node-output\): ok$/m);
  assert.match(child.stdout, /^ {2}final: RECOMMEND Acme unit=\$12\.50 lead=9d$/m);
  assert.match(child.stdout, /^elastic: accepted=true rounds=2 peakMembers=5 peakInFlight=2$/m);
  assert.match(child.stdout, /^ {2}round 2: billing$/m);
});
