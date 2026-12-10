// "Add the Reviewer to the desk's team": the served Slack desk on the loopback, the team added from the CLI, the Planner's
// ask answered by the Reviewer in the same served project, and the reading Reviewer steered from Studio and from the CLI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AskedRun, startDesk, waitFor } from "./serve-slack-loopback-team.ts";

const question = "Ask the Reviewer to check the report.";
const added = "Added Reviewer to the Desk team. Desk's agents can ask Reviewer.";

test("before the add, the Planner says the Reviewer is not on the team", { timeout: 120_000 }, async () => {
  const desk = await startDesk({ stepMs: 0 });
  try {
    const entries = await desk.get<{ entries: { id: string; agents?: { id: string; team: boolean }[] }[] }>("/studio/v1/entries");
    assert.deepEqual(entries.entries.find(entry => entry.id === "desk")?.agents?.find(agent => agent.id === "reviewer"),
      { id: "reviewer", name: "Reviewer", team: false });
    const text = await (await desk.ask(question)).reply();
    assert.equal(text, "Planner: The Reviewer is not on the Desk team. Add it in Studio or run: omega team add reviewer --entry desk");
  } finally { await desk.close(); }
});

test("the CLI adds the Reviewer; the Planner asks it and the reply posts when the Reviewer answers", { timeout: 120_000 }, async () => {
  const desk = await startDesk({ stepMs: 0 });
  try {
    const add = await desk.cli("team", "add", "reviewer", "--entry", "desk");
    assert.deepEqual([add.code, add.stdout, add.stderr], [0, `${added}\n`, ""]);
    const again = await desk.cli("team", "add", "reviewer", "--entry", "desk");
    assert.equal(again.stdout, "Reviewer is already on the Desk team.\n");

    const text = await (await desk.ask(question)).reply();
    assert.equal(text, "Reviewer picked up ask-1\nPlanner: I verified the report.");

    const runs = (await desk.get<{ runs: { id: string }[] }>("/studio/v1/runs")).runs;
    assert.equal(runs.length, 1, "the Reviewer's run is an asked run, not a run of its own in the list");
    const planner = await desk.get<{ steps: { output?: { toolResults?: { name: string; content: { runId?: string } }[] } }[] }>(
      `/studio/v1/runs/${runs[0]!.id}`);
    const ask = planner.steps.flatMap(step => step.output?.toolResults ?? []).find(result => result.name === "ask_agent");
    assert.ok(ask?.content.runId, "expected the ask_agent result to name the Reviewer's run");
    const asked = await desk.get<AskedRun>(`/studio/v1/runs/${ask.content.runId}`);
    assert.equal(asked.workflowId, "reviewer");
    assert.equal(asked.status, "succeeded");
    assert.deepEqual({ runId: asked.askedBy?.runId, callId: asked.askedBy?.callId, agentName: asked.askedBy?.agentName },
      { runId: runs[0]!.id, callId: "ask-1", agentName: "Planner" });
  } finally { await desk.close(); }
});

test("a steer through Studio and one through the CLI reach the reading Reviewer with one step numbering", { timeout: 150_000 }, async () => {
  const desk = await startDesk({ stepMs: 1_500 });
  try {
    assert.equal((await desk.cli("team", "add", "reviewer", "--entry", "desk")).stdout, `${added}\n`);
    const asking = await desk.ask(question);
    const plannerRunId = await waitFor("the desk's run", async () =>
      (await desk.get<{ runs: { id: string }[] }>("/studio/v1/runs")).runs[0]?.id);
    const reviewerRunId = await waitFor("the Reviewer's run", async () =>
      (await desk.get<AskedRun>(`/studio/v1/runs/${plannerRunId}`)).pendingAsks?.find(ask => ask.runId !== null)?.runId ?? undefined);

    const stepOf = (receipt: unknown) => {
      const match = /^Steer delivered to Reviewer at step (\d+)$/.exec(String(receipt));
      assert.ok(match, `receipt: ${String(receipt)}`);
      return Number(match[1]);
    };
    const viaStudio = await desk.post(`/studio/v1/runs/${reviewerRunId}/steer`, { message: "Check the totals." });
    assert.equal(viaStudio.status, 200, JSON.stringify(viaStudio.body));
    assert.equal(viaStudio.body.status, "delivered");
    assert.equal(stepOf(viaStudio.body.receipt), viaStudio.body.step);

    const viaCli = await desk.cli("runs", "steer", reviewerRunId, "Check the sign-off.");
    assert.equal(viaCli.code, 0, viaCli.stdout + viaCli.stderr);
    const cliStep = stepOf(viaCli.stdout.trim());
    assert.ok(cliStep > (viaStudio.body.step as number), "the second steer lands at a later step");

    // One numbering: a step is the 1-based model call that read the steer, in the Reviewer's own trace.
    const text = await asking.reply();
    const tree = await desk.get<{ nodes: { kind: string; call?: { content?: { prompt?: { content?: unknown }[] } } }[] }>(
      `/studio/v1/runs/${reviewerRunId}/trace-tree`);
    const prompts = tree.nodes.filter(node => node.kind === "model").map(node => JSON.stringify(node.call?.content?.prompt ?? []));
    const readAt = (message: string) => prompts.findIndex(prompt => prompt.includes(`] ${message}`)) + 1;
    assert.equal(readAt("Check the totals."), viaStudio.body.step);
    assert.equal(readAt("Check the sign-off."), cliStep);

    assert.match(text, /^Reviewer picked up ask-1\nPlanner: I verified the report\. Totals checked as asked\.$/);
  } finally { await desk.close(); }
});
