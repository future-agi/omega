// An attempt that ends with an exception (here: core's store rejects the run's final save, as a full disk
// would) over the real HTTP routes in one process: the real runner, Studio's dev store and run index. The
// first workflow is input -> output (no model); the second has an agent step on a function model
// (deterministic) gated by the test. The run store is an in-memory store whose first save rejects on purpose.
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, withStudioToken } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.allSettled(handles.splice(0).map((handle) => handle.close())); });

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "out",
  nodes: [{ id: "input", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-out", source: "input", target: "out" }]
};

/** Core's run store with its first `save` rejected; everything after works. */
function storeFailingFirstSave(): WorkflowRunStore {
  const base = new InMemoryWorkflowRunStore();
  let failures = 1;
  return {
    get: base.get.bind(base), list: base.list.bind(base), saveIf: base.saveIf.bind(base),
    save: async (input) => {
      if (failures > 0) { failures -= 1; throw new Error("disk full"); }
      return base.save(input);
    }
  };
}

const post = (server: StudioServerHandle, route: string, body: unknown) =>
  fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("an attempt that ends with an exception (no model; a store that rejects its first save)", () => {
  it("leaves its run interrupted at its last checkpoint, not running: the list says so and Continue finishes it", async () => {
    const server = await startStudioServer({ token: TOKEN, store: storeFailingFirstSave(), fixture: { workflow } });
    handles.push(server);
    const failed = await post(server, "/studio/v1/runs", { input: "hello" });
    expect(failed.status).toBe(500);
    expect((await failed.json()).error.message).toContain("disk full");

    const listed = (await (await fetch(`${server.url}/studio/v1/runs`)).json()).runs as Array<{ id: string; status: string; lastCheckpointId?: string }>;
    expect(listed).toHaveLength(1);
    const run = listed[0]!;
    expect(run.status).toBe("interrupted");
    expect(typeof run.lastCheckpointId).toBe("string");
    // A read of the run still reports why the attempt failed; it never looks successful.
    const read = await fetch(`${server.url}/studio/v1/runs/${run.id}`);
    expect(read.status).toBe(500);
    expect((await read.json()).error).toMatchObject({ code: "run_failed", message: "disk full" });

    const continued = await post(server, `/studio/v1/runs/${run.id}/continue`, { checkpointId: run.lastCheckpointId });
    expect(continued.status).toBe(200);
    expect(await continued.json()).toMatchObject({ id: run.id, status: "succeeded", output: "hello" });
    expect(await (await fetch(`${server.url}/studio/v1/runs/${run.id}`)).json()).toMatchObject({ id: run.id, status: "succeeded" });
    expect((await (await fetch(`${server.url}/studio/v1/runs`)).json()).runs).toEqual([expect.objectContaining({ id: run.id, status: "succeeded" })]);
  });

  it("function model (deterministic): a cancelled run whose save fails ends cancelled, and Continue refuses it", async () => {
    let entered!: () => void;
    const answering = new Promise<void>((resolve) => { entered = resolve; });
    const model = functionModel({ id: "gated-function-deterministic", respond: async () => { entered(); await new Promise(() => undefined); return "never"; } });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
    const gated: AgentWorkflow = {
      id: "answer", name: "Answer", entryNodeIds: ["input"],
      nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }],
      edges: [{ id: "input-answer", source: "input", target: "answer" }]
    };
    const server = await startStudioServer({ token: TOKEN, store: storeFailingFirstSave(), fixture: {
      workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] }
    } });
    handles.push(server);
    const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
    const run = await client.run({ input: "hello" }, { background: true });
    await answering;
    await client.cancel(run.id).catch(() => undefined); // the cancel's own read meets the failed save
    const listed = (await client.listRuns()).runs.find((item) => item.id === run.id);
    expect(listed?.status).toBe("cancelled");
    const refused = await post(server, `/studio/v1/runs/${run.id}/continue`, {});
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.message).toContain("already ended (cancelled)");
  });
});
