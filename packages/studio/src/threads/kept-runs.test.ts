// A workflow module that brings its own run store keeps a deleted thread's runs (Studio does not delete from it):
// `GET /studio/v1/info` says so up front (`store.deletesRuns: false`), so the page never says "deleted with it", and the
// delete answers which runs were kept. With Studio's own store, info says true and the runs go with the thread.
// No model is involved: the workflows are deterministic and never leave the machine.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(ownStore: boolean) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-kept-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), ...(ownStore ? { runs: new InMemoryWorkflowRunStore() } : {}) });
  const project: StudioProject = {
    name: "kept-runs", root: dir, source: "manifest", secretValues: [],
    entries: [{
      id: "echo", kind: "workflow", label: "echo", source: { module: "./echo.ts", export: "workflow" },
      body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } }
    }]
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  return new StudioClient({ baseUrl: server.url, token: server.token });
}

describe("a deleted thread's runs, kept or deleted (no model)", () => {
  it("the workflow's own run store: info says runs are not deleted, the delete keeps the run and it still reads", async () => {
    const client = await start(true);
    expect((await client.info()).store.deletesRuns).toBe(false);
    const thread = await client.createThread({ entryId: "echo" });
    const run = await client.runOnThread(thread.id, { input: "kept" });
    expect(await client.deleteThread(thread.id)).toEqual({ threadId: thread.id, deletedRunIds: [], keptRunIds: [run.id] });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
  });

  it("Studio's own store: info says runs are deleted with their thread, and they are", async () => {
    const client = await start(false);
    expect((await client.info()).store.deletesRuns).toBe(true);
    const thread = await client.createThread({ entryId: "echo" });
    const run = await client.runOnThread(thread.id, { input: "gone" });
    expect(await client.deleteThread(thread.id)).toEqual({ threadId: thread.id, deletedRunIds: [run.id], keptRunIds: [] });
  });
});
