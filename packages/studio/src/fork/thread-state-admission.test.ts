// `POST /studio/v1/threads/{threadId}/state` on an Omega (native) thread holds the thread's start admission, as a fork
// does (fork/routes.ts): another start in its pre-event window (holding the admission, its run not linked yet) is not
// forked beside. The write waits, then plans at the thread's newest run once that start has linked. Released on every path.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { admitOnThread, threadsBeingAdmitted } from "../threads/thread-admission.js";

const FAST = JSON.stringify({ route: "fast" });
const SLOW = JSON.stringify({ route: "slow" });
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function routerEntry(): StudioProjectEntry {
  const model = functionModel({ id: "state-admission-scripted-deterministic", respond: async () => FAST });
  const route = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Route.", memory: false });
  const definition = defineWorkflow({
    id: "router", name: "Router",
    steps: [inputStep("input"), agentStep("route", route), decisionStep("fast", { label: "Fast lane" }), decisionStep("slow", { label: "Slow lane" }), outputStep("final")],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.content", equals: FAST } }),
      workflowEdge("route", "slow", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
      workflowEdge("fast", "final"),
      workflowEdge("slow", "final")
    ]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "router", kind: "workflow", label: "router", source: { module: "./entries/router.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-state-admission-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "state-admission-unit", root: dir, source: "manifest", secretValues: [], entries: [routerEntry()] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), devStore };
}

const write = (client: StudioClient, threadId: string, request: unknown) =>
  client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request);
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe("thread state update holds the thread's start admission (native Omega thread)", () => {
  it("waits while another start holds the thread's pre-event window, then plans once it holds the thread", async () => {
    const { client, devStore } = await start();
    const thread = await client.createThread({ entryId: "router" });
    const first = await client.runOnThread(thread.id, { input: { question: "where?" } });
    // Another start in its pre-event window: it holds the admission and has not linked its run yet.
    const release = await admitOnThread(devStore, thread.id);
    let done = false;
    const pending = write(client, thread.id, { values: { content: SLOW }, asNode: "route" }).finally(() => { done = true; });
    void pending.catch(() => undefined);
    try {
      await settle();
      expect(done).toBe(false);
      expect(devStore.threads.runsOf(thread.id)).toEqual([first.id]);
    } finally { release(); }
    // The write plans only once it holds the thread: one new run on the thread, never a second start beside the holder's.
    const written = await pending;
    expect(written.run.status).toBe("paused");
    expect(devStore.threads.runsOf(thread.id)).toEqual([first.id, written.run.id]);
    expect(written.state.runId).toBe(written.run.id);
    expect(threadsBeingAdmitted(devStore)).toBe(0);
  });

  it("an ordinary write is unchanged, and a refused write releases the admission", async () => {
    const { client, devStore } = await start();
    const thread = await client.createThread({ entryId: "router" });
    await client.runOnThread(thread.id, { input: { question: "where?" } });
    const refused = await write(client, thread.id, { values: { content: SLOW }, asNode: "route", checkpointId: "no-such-checkpoint" })
      .then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(StudioClientError);
    expect(threadsBeingAdmitted(devStore)).toBe(0);
    const written = await write(client, thread.id, { values: { content: SLOW }, asNode: "route" });
    expect(written.run.status).toBe("paused");
    expect(written.plan).toMatchObject({ kind: "fork", frontier: ["slow"], editedNodeIds: ["route"] });
    expect(threadsBeingAdmitted(devStore)).toBe(0);
  });
});
