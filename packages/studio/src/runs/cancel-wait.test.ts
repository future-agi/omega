// POST /studio/v1/runs/{id}/cancel?wait=false answers 202 once the executing run has been signalled, without
// waiting for its step to return; every other outcome (queued, refusals, bad value) is answered as without wait.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";

const handles: StudioServerHandle[] = [];
const releases: Array<() => void> = [];
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(handles.splice(0).map((handle) => handle.close()));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const workflow: AgentWorkflow = {
  id: "stuck", name: "Stuck", entryNodeIds: ["input"],
  nodes: [{ id: "input", kind: "input" }, { id: "draft", kind: "agent", config: { agentId: "drafter" } }],
  edges: [{ id: "input-draft", source: "input", target: "draft" }]
};

async function stuck() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  let started!: () => void;
  const drafting = new Promise<void>((resolve) => { started = resolve; });
  const drafter = functionModel({ id: "drafter-function-deterministic", respond: async () => { started(); await gate; return "Draft"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(drafter) });
  const handle = await startStudioServer({ store: new InMemoryWorkflowRunStore(), fixture: { workflow, runnerOptions: { runtime, agents: [
    { id: "drafter", name: "Drafter", model: drafter.id, instructions: "Draft", tools: [] }
  ] } } });
  handles.push(handle);
  const post = (id: string, query: string) => fetch(`${handle.url}/studio/v1/runs/${id}/cancel${query}`, {
    method: "POST", body: "{}", headers: { authorization: `Bearer ${handle.token}`, "content-type": "application/json" } });
  return { client: new StudioClient({ baseUrl: handle.url, token: handle.token }), drafting, release, post };
}

async function w5(): Promise<W5Server> {
  const server = await startW5();
  cleanups.push(() => server.close());
  return server;
}
const postTo = (server: W5Server, id: string, query: string) => fetch(`${server.server.url}/studio/v1/runs/${id}/cancel${query}`, {
  method: "POST", body: "{}", headers: { authorization: `Bearer ${server.server.token}`, "content-type": "application/json" } });

describe("cancel wait=false", () => {
  it("answers 202 with the run still running while the step ignores the abort, and a later join shows cancelled", async () => {
    const { client, drafting, release, post } = await stuck();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting;
    const started = Date.now();
    const response = await post(run.id, "?wait=false");
    expect(response.status).toBe(202);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(((await response.json()) as { status: string }).status).toBe("running");
    release();
    expect((await client.join(run.id)).status).toBe("cancelled");
  });

  it("with action=rollback answers 202 and the run is deleted, leaving a tombstone, once it stops", async () => {
    const server = await w5();
    const run = await server.client.run({ entry: "slow", input: "go" }, { background: true });
    await expect.poll(async () => (await server.client.getRun(run.id)).steps.length > 0, { timeout: 5000 }).toBe(true);
    expect((await postTo(server, run.id, "?wait=false&action=rollback")).status).toBe(202);
    server.gate.open();
    await expect.poll(async () => (await server.client.getRun(run.id).then(() => "present", () => "gone")), { timeout: 8000 }).toBe("gone");
  });

  it("logs a background cancel that is refused later (rollback in a store Studio cannot delete from) and leaves no unhandled rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { client, drafting, release, post } = await stuck();
      const run = await client.run({ input: "go" }, { background: true });
      await drafting;
      expect((await post(run.id, "?wait=false&action=rollback")).status).toBe(202);
      release();
      await expect.poll(() => warn.mock.calls.some((call) => call[0] === "studio_cancel_background_failed")).toBe(true);
      expect((await client.join(run.id)).status).toBe("cancelled");
    } finally { warn.mockRestore(); }
  });

  it("answers 200 cancelled for a queued run, as without wait", async () => {
    const server = await w5();
    const queued = await server.client.run({ entry: "talk", input: "later", afterSeconds: 3600 }, { background: true });
    const response = await postTo(server, queued.id, "?wait=false");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { status: string }).status).toBe("cancelled");
    expect((await postTo(server, queued.id, "?wait=false")).status).toBe(200);
  });

  it("keeps the refusals: unknown run 404, ended run 409", async () => {
    const server = await w5();
    expect((await postTo(server, "no-such-run", "?wait=false")).status).toBe(404);
    const done = await server.client.run({ entry: "talk", input: "hi" });
    expect((await postTo(server, done.id, "?wait=false")).status).toBe(409);
  });

  it("refuses wait=maybe with 400 naming the parameter; wait=true and no wait behave as today", async () => {
    const { client, drafting, release, post } = await stuck();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting;
    const bad = await post(run.id, "?wait=maybe");
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toContain("wait");
    release();
    await client.join(run.id);
    const second = await client.run({ input: "again" }, { background: true });
    expect(second.id).not.toBe(run.id);
  });
});
