// A fork, replay or state write under a changed graph answers 409 even when the caller acknowledges drift: the caller
// of the planner must pass allowGraphChange, and Studio does not. Scripted (deterministic) function models; no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, approvalStep, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioRunView } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FAST = JSON.stringify({ route: "fast" });
const SLOW = JSON.stringify({ route: "slow" });
const TO_SLOW = [{ nodeId: "route", op: "replace" as const, path: "/content", value: SLOW }];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The fixture's `router` with a deterministic function model. `slow-config` renames an edge id: a label would not change the graph fingerprint, an edge id does. */
function routerEntry(edit: "none" | "slow-config" = "none"): StudioProjectEntry {
  const model = functionModel({ id: "fork-graph-change-scripted-deterministic", respond: async () => FAST });
  const route = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Route.", memory: false });
  const definition = defineWorkflow({
    id: "router", name: "Router",
    steps: [inputStep("input"), agentStep("route", route), decisionStep("fast", { label: "Fast lane" }),
      decisionStep("slow", { label: "Slow lane" }), outputStep("final")],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.content", equals: FAST } }),
      workflowEdge("route", "slow", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
      workflowEdge("fast", "final"),
      workflowEdge("slow", "final", edit === "slow-config" ? { id: "slow-to-final-changed" } : {})
    ]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return entry("router", definition, app);
}

function entry(id: string, definition: { readonly workflow: AgentWorkflow }, app: unknown): StudioProjectEntry {
  const workflow = definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start(dir: string, router: StudioProjectEntry = routerEntry()) {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "fork-graph-change", root: dir, source: "manifest", secretValues: [], entries: [router] };
  const server = await startStudioServer({ project, devStore });
  const stop = async () => { await server.close(); devStore.close(); };
  cleanups.push(stop);
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), server, devStore, stop };
}

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-fork-graph-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const afterRoute = (run: StudioRunView) => run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route"))!;

describe("a changed graph over /studio/v1", () => {
  it("a Studio fork or replay under a changed graph answers 409 checkpoint_not_forkable even with acknowledgeDrift and starts no run", async () => {
    const dir = workspace();
    const first = await start(dir);
    const thread = await first.client.createThread({ entryId: "router" });
    const parent = await first.client.runOnThread(thread.id, { input: { question: "where?" } });
    const at = afterRoute(parent);
    await first.stop();
    const changed = await start(dir, routerEntry("slow-config"));
    const runs = (await changed.client.listRuns()).runs.length;
    for (const patch of [undefined, TO_SLOW]) {
      const request = { checkpointId: at.id, acknowledgeDrift: true, ...(patch === undefined ? {} : { patch }) };
      const refused = await refusal(changed.client.fork(parent.id, request));
      expect([refused.status, refused.code, refused.details?.refusal]).toEqual([409, "checkpoint_not_forkable", "workflow_graph_changed"]);
      expect(refused.message).toBe("Can't fork: the workflow graph changed since this checkpoint was written.");
      expect(refused.details?.checkpointId).toBe(at.id);
      const previewed = await refusal(changed.client.previewFork(parent.id, request));
      expect([previewed.status, previewed.code, previewed.details?.refusal]).toEqual([409, "checkpoint_not_forkable", "workflow_graph_changed"]);
    }
    expect((await changed.client.listRuns()).runs).toHaveLength(runs);
    expect((await changed.client.getThread(thread.id)).runCount).toBe(1);
  }, 20_000);

  it("a Studio state write under a changed graph answers 409 checkpoint_not_forkable even with acknowledgeDrift and starts no run", async () => {
    const dir = workspace();
    const first = await start(dir);
    const thread = await first.client.createThread({ entryId: "router" });
    const parent = await first.client.runOnThread(thread.id, { input: { question: "where?" } });
    const at = afterRoute(parent);
    await first.stop();
    const changed = await start(dir, routerEntry("slow-config"));
    const runs = (await changed.client.listRuns()).runs.length;
    const refused = await refusal(changed.client.send("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/state`,
      { values: { content: SLOW }, asNode: "route", checkpointId: at.id, acknowledgeDrift: true }));
    expect([refused.status, refused.code, refused.details?.refusal]).toEqual([409, "checkpoint_not_forkable", "workflow_graph_changed"]);
    expect((await changed.client.listRuns()).runs).toHaveLength(runs);
    expect((await changed.client.getThread(thread.id)).runCount).toBe(1);
  }, 20_000);

  it("a decision on a run whose graph a deploy changed names the fork, and that request starts a run that waits again", async () => {
    const dir = workspace();
    const release = (more: boolean) => entry("release", defineWorkflow({
      id: "release", name: "Release", steps: [inputStep("input"), approvalStep("gate", { reason: "Ship it?" }), ...(more ? [decisionStep("scan")] : []), outputStep("final")]
    }), createOmega({ trace: new InMemoryTraceSink() }));
    const first = await start(dir, release(false));
    const parked = await first.client.run({ entry: "release", input: {} });
    expect(parked.status).toBe("waiting");
    await first.stop();
    const changed = await start(dir, release(true));
    const checkpointId = parked.checkpoints.at(-1)!.id;
    const refused = await refusal(changed.client.send("POST", `/studio/v1/runs/${parked.id}/resume`, { checkpointId, approval: { nodeId: "gate", approved: true } }));
    expect([refused.status, refused.code]).toEqual([409, "invalid_run"]);
    expect(refused.message).toBe(`Run ${parked.id} ran a graph no entry of this project declares any more. To run it under the new graph, fork its last checkpoint: `
      + `POST /studio/v1/runs/${parked.id}/fork with checkpointId, "allowGraphChange": true and "acknowledgeDrift": true. The fork is a new run and asks for its approval again.`);
    const forked = await changed.client.fork(parked.id, { checkpointId, allowGraphChange: true, acknowledgeDrift: true });
    expect(forked.run.status).toBe("waiting");
    expect(forked.run.id).not.toBe(parked.id);
    await changed.stop();
    // With its entry gone the run cannot be forked either: the refusal says what brings it back, and that works.
    const gone = await start(dir, routerEntry());
    const lost = await refusal(gone.client.send("POST", `/studio/v1/runs/${parked.id}/resume`, { checkpointId, approval: { nodeId: "gate", approved: true } }));
    expect([lost.status, lost.message]).toEqual([409, `Run ${parked.id} ran a graph no entry of this project declares any more. Its entry release is gone: add it to the project again to go on with the run.`]);
    await expect(gone.client.fork(parked.id, { checkpointId, allowGraphChange: true, acknowledgeDrift: true })).rejects.toMatchObject({ code: "entry_unavailable" });
    await gone.stop();
    const back = await start(dir, release(false));
    expect((await back.client.send<StudioRunView>("POST", `/studio/v1/runs/${parked.id}/resume`, { checkpointId, approval: { nodeId: "gate", approved: true } })).status).toBe("succeeded");
  }, 20_000);
});
