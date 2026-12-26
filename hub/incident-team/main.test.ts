// The keyless test `omega hub check` runs: the first answer is rejected by your check, a helper team is
// told why, and the result is accepted only when the check passes on the helper's answer and the merge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSocietyTree } from "@omega/core";
import { scriptedModel, withCallBudget } from "@omega/core/testing";
import { LOGS, check, createMembers, createPlanner, exitCodeFor, liveTeam, run, story, team, withIncidentContext } from "./main.ts";

test("rejected, a helper team told why, accepted only on the check", async () => {
  const { lines } = await run();
  assert.deepEqual(lines.slice(2, 8), [
    "  answer: the database ran out of connections",
    '  your check: rejected, "14:05:40 db pool 97/100 connections in use" is after the first 500',
    "helper team, told why: sre (logs), reviewer (cause), dev (fix)",
    "  answer: deploy d-4812 set the payment timeout to 0 ms",
    "  your check: passed, and again on the merged result",
    "accepted: deploy d-4812 set the payment timeout to 0 ms"
  ]);
  assert.match(lines.at(-1)!, /^limits: 1 of 1 helper levels, \d+ model calls, finished inside the deadline$/);
});

test("the check rejects a quote that is not in the logs and one after the first 500", async () => {
  assert.equal((await check({ artifact: 'QUOTE "made up"' })).ok, false);
  assert.equal((await check({ artifact: `QUOTE "${LOGS[4]}"` })).ok, false);
  assert.equal((await check({ artifact: `QUOTE "${LOGS[1]}"` })).ok, true);
});

test("with no depth left the tree fails instead of guessing", async () => {
  const charter = { goal: "Find why checkout returns 500 since 14:05", successCriteria: ["x"], budget: { steps: 6, depthRemaining: 1 }, authorityScope: [] };
  const tree = await runSocietyTree(charter, team, {}, { verifyNode: check, maxWallClockMs: 60_000, runtimeOptions: { decompositionProvider: createPlanner(), workerProvider: createMembers(), maxPeerRounds: 0, roleSource: "fixed" } });
  assert.equal(tree.rootResult.succeeded, false);
});

test("every live member request carries the logs (members never see the charter goal)", async () => {
  const seen: string[] = [];
  const model = withIncidentContext({ id: "m", supports: ["text"], async generate(request: { messages: { role: string; content: unknown }[] }) { seen.push(String(request.messages.at(-1)?.content)); return { content: "ok" }; } } as never);
  await (model as { generate(r: unknown): Promise<unknown> }).generate({ agent: {}, messages: [{ role: "user", content: "Name the cause" }], tools: [], modalities: ["text"] });
  assert.match(seen[0] ?? "", /Name the cause/);
  for (const line of LOGS) assert.ok((seen[0] ?? "").includes(line));
});

test("a live run counts the planner and the members on one budget", async () => {
  const model = withCallBudget(scriptedModel({ id: "live", turns: [{ content: "one" }, { content: "two" }, { content: "three" }] }), { maxCalls: 2 });
  const { planner, members } = liveTeam(model);
  const ask = (who: typeof planner) => who.generate({ agent: {}, messages: [{ role: "user", content: "Go" }], tools: [], modalities: ["text"] } as never);
  await ask(planner);
  await ask(members);
  await assert.rejects(async () => ask(planner));
  await assert.rejects(async () => ask(members));
  assert.equal(model.calls, 2);
});

test("a run that used its whole budget says so", async () => {
  const { tree } = await run();
  assert.match(story(tree, 30, 30).at(-1)!, /^the cap of 30 model calls was reached/);
  assert.match(story(tree, 29, 30).at(-1)!, /^limits: /);
});

test("a team answer your check did not accept exits non-zero (the omega hub run contract)", async () => {
  const { tree } = await run();
  assert.equal(exitCodeFor(tree), 0);
  assert.equal(exitCodeFor({ ...tree, rootResult: { ...tree.rootResult, succeeded: false } }), 1);
});

test("an accepted answer with no FIX line says so instead of printing undefined (a live planner may plan no fix subtask)", () => {
  // Seen live on Vertex (lane L1, 10-13): the planner made two subtasks and no "fix" one, and the run printed "fix: undefined".
  const tree = {
    events: [],
    rootNode: { id: "root", charter: { goal: "Find why checkout returns 500 since 14:05", budget: { depthRemaining: 2 } } },
    rootResult: { succeeded: true, mergedArtifact: `CAUSE deploy d-4812 set the payment timeout to 0 ms\nQUOTE "${LOGS[1]}"`, terminationReason: "" },
    metrics: { maxDepthReached: 0 }
  } as unknown as Parameters<typeof story>[0];
  const lines = story(tree, 6);
  assert.ok(!lines.some((line) => line.includes("undefined")), lines.join("\n"));
  assert.ok(lines.includes("  fix: (the answer has no FIX line)"), lines.join("\n"));
  assert.ok(lines.includes(`  evidence: "${LOGS[1]}"`), lines.join("\n"));
});
