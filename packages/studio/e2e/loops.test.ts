// Bounded loops, end to end at the API: the BUILT `omega dev` CLI as real OS processes (one killed with SIGKILL in
// the middle of a loop and restarted), its real worker and SQLite dev store, on a copy of the Studio fixture project
// with two entries added: the sample "draft, review, revise until approved, max 3" (`loops`, its reviewer approves
// draft v2) and `loops-strict` (its reviewer never approves). Both models are functionModel (deterministic: each
// reply is a function of the request), so a restarted process answers as the first would. Nothing else is faked.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { studioLoopPassesOf, studioPassLabel, type StudioRunView } from "@omega/studio-protocol";
import { fixtureCopy, killDevs, poll, removeTempDirs, startDev } from "./dev-cli.js";

/** The sample as a project entry module; `APPROVE_AT` is the draft the reviewer approves (null: never). */
const entrySource = (approveAt: number | null, writerDelayMs: number) => `// Studio loops e2e entry (functionModel, deterministic).
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, workflowEdge, workflowLoopEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const APPROVE_AT: number | null = ${JSON.stringify(approveAt)};
const version = (text: string) => Math.max(0, ...[...text.matchAll(/Draft v(\\d+)/g)].map((match) => Number(match[1])));
const last = (request: { messages: readonly unknown[] }) => JSON.stringify(request.messages.at(-1));
const writer = functionModel({ id: "loops-writer", respond: async (request) => {
  await new Promise((resolve) => setTimeout(resolve, ${writerDelayMs}));
  return "Draft v" + (version(last(request)) + 1) + ": Announce bounded loops.";
} });
const reviewer = functionModel({ id: "loops-reviewer", respond: (request) => {
  const draft = version(last(request));
  return APPROVE_AT !== null && draft >= APPROVE_AT ? "APPROVED" : "REVISE: Draft v" + draft + " needs a sharper first line.";
} });
const write = agent({ id: "writer", name: "Writer", model: writer.id, instructions: "Write the next draft.", memory: false });
const review = agent({ id: "reviewer", name: "Reviewer", model: reviewer.id, instructions: "Approve or ask for a revision.", memory: false });
export const workflow = defineWorkflow({
  id: "revise-until-approved", name: "Draft, review, revise until approved",
  steps: [inputStep("brief"), agentStep("draft", write, { input: { brief: "{{input}}", feedback: "{{nodes.review.content}}" } }),
    agentStep("review", review, { input: { draft: "{{nodes.draft.content}}" } }),
    outputStep("publish", { input: { draft: "{{nodes.draft.content}}", verdict: "{{nodes.review.content}}" } })],
  edges: [workflowEdge("brief", "draft"), workflowEdge("draft", "review"),
    workflowLoopEdge("review", "draft", { id: "revise", label: "until approved", until: { path: "output.content", equals: "APPROVED" }, maxPasses: 3 }),
    workflowEdge("review", "publish", { kind: "fallback" })]
});
export const app = createOmega({ providers: [writer, reviewer] });
`;

/** A fixture copy with `loops` (approves v2, each draft takes 1.2 s) and `loops-strict` (never approves). */
async function loopsProject(name: string): Promise<string> {
  const project = await fixtureCopy(name);
  writeFileSync(path.join(project, "entries", "loops.ts"), entrySource(2, 1_200));
  writeFileSync(path.join(project, "entries", "loops-strict.ts"), entrySource(null, 0));
  const manifestPath = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  manifest.entries.push({ id: "loops", kind: "workflow", module: "./entries/loops.ts", export: "workflow", label: "Revise until approved" },
    { id: "loops-strict", kind: "workflow", module: "./entries/loops-strict.ts", export: "workflow", label: "Strict reviewer" });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return project;
}

const passes = (run: StudioRunView, nodeId: string) => run.steps.filter((step) => step.nodeId === nodeId).map((step) => studioPassLabel(studioLoopPassesOf(step)));
const ended = (run: StudioRunView) => !["running", "queued"].includes(run.status);

afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

describe("bounded loops through the built omega dev (functionModel, deterministic)", () => {
  it("serves the loop edge in the graph, runs until approved at pass 2, hits 3 passes, and stops at a run's own step limit", async () => {
    const dev = await startDev(await loopsProject("loops-api"));
    const graph = await dev.client.entryGraph("loops");
    expect(graph.edges.find((edge) => edge.id === "revise")).toMatchObject({
      source: "review", target: "draft", loop: { until: { path: "output.content", equals: "APPROVED" }, maxPasses: 3 }
    });
    expect(graph.issues.filter((issue) => issue.severity === "error")).toEqual([]);

    const approved = await dev.client.run({ entry: "loops", input: "Announce bounded loops" });
    expect(approved.status).toBe("succeeded");
    expect(approved.steps.map((step) => step.nodeId)).toEqual(["brief", "draft", "review", "draft", "review", "publish"]);
    expect(passes(approved, "review")).toEqual(["pass 1 of 3", "pass 2 of 3"]);
    expect(approved.output).toEqual({ draft: "Draft v2: Announce bounded loops.", verdict: "APPROVED" });
    expect(approved.stopReason?.message).toBe('Finished: loop "revise" exit condition met at pass 2');

    const strict = await dev.client.run({ entry: "loops-strict", input: "Announce bounded loops" });
    expect(passes(strict, "draft")).toEqual(["pass 1 of 3", "pass 2 of 3", "pass 3 of 3"]);
    expect(strict.stopReason?.message).toBe('Finished: loop "revise" hit 3 passes');

    const cut = await dev.client.run({ entry: "loops-strict", input: "Announce bounded loops", metadata: { studioStepLimit: 5 } });
    expect(cut.status).toBe("failed");
    expect(cut.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 5, message: 'Stopped at the step limit of 5 steps: loop "revise" in pass 3 of 3' });
    expect(cut.steps).toHaveLength(5);
    const refused = await fetch(`${dev.url}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "loops", input: "x", metadata: { studioStepLimit: 0 } })
    });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatchObject({ code: "invalid_run", details: { field: "metadata.studioStepLimit" } });
  }, 120_000);

  it("a run SIGKILLed in pass 2's draft is interrupted at the loop-back checkpoint; after a restart Continue runs pass 2 only once", async () => {
    const project = await loopsProject("loops-crash");
    const dev1 = await startDev(project);
    const started = await dev1.client.run({ entry: "loops", input: "Announce bounded loops" }, { background: true });
    // The third checkpoint is pass 1's review going round: the next step is pass 2's draft (1.2 s).
    const running = await poll(() => dev1.client.getRun(started.id), (run) => run.checkpoints.length >= 3, "the loop-back checkpoint", 60_000);
    const back = running.checkpoints[2]!;
    expect(back).toMatchObject({ superstep: 2, nextNodeIds: ["draft"] });
    expect(back.state.loops).toMatchObject({ revise: { pass: 2, maxPasses: 3, status: "running" } });
    dev1.child.kill("SIGKILL");
    await dev1.exited;

    const dev2 = await startDev(project);
    const interrupted = await dev2.client.getRun(started.id);
    expect(interrupted).toMatchObject({ status: "interrupted", lastCheckpointId: back.id });
    await dev2.client.continueRun(started.id, { checkpointId: back.id }, { background: true });
    const done = await poll(() => dev2.client.getRun(started.id), ended, "the continued run", 60_000);
    expect(done.status).toBe("succeeded");
    expect(done.steps.map((step) => step.nodeId)).toEqual(["brief", "draft", "review", "draft", "review", "publish"]);
    expect(passes(done, "draft")).toEqual(["pass 1 of 3", "pass 2 of 3"]);
    expect(done.output).toEqual({ draft: "Draft v2: Announce bounded loops.", verdict: "APPROVED" });
    expect(done.stopReason?.message).toBe('Finished: loop "revise" exit condition met at pass 2');
    expect(done.metadata).toMatchObject({ resumedFromCheckpointId: back.id });
  }, 180_000);
});
