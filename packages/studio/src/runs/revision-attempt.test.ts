// Attempt dispatch and checkpoint fencing. Two StudioDevStore connections on one SQLite file stand in for two
// processes of one deployment: the process that runs an attempt, and the one that takes its lease away. Behind
// revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) with a runtime identity, an attempt whose lease is lost must neither write a checkpoint nor
// dispatch a new tool call, even one its model already planned in the same batch; a worker's attempt asks the parent before each
// tool call it dispatches. Flag off (no runtime identity): as today.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentWorkflow } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { executeWorkerAttempt } from "../worker/exec.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const identity: RuntimeIdentity = { deploymentId: "attempt-deployment", revision: 1, runtimeId: "old", incarnation: "boot-1" };

function gate() {
  let open!: () => void, entered!: () => void;
  const released = new Promise<void>((resolve) => { open = resolve; });
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  return { released, reached, open, entered };
}

/** Tools `first` (blocks until the test opens the gate) and `second` (counts), a model that plans both in one batch, and a tool-step flow. */
function scene() {
  const calls = { first: 0, second: 0 };
  const held = gate();
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "first", description: "First.", inputSchema: { type: "object" }, async execute() {
    calls.first += 1; held.entered(); await held.released; return { done: "first" };
  } }));
  tools.register(defineTool({ name: "second", description: "Second.", inputSchema: { type: "object" }, execute() {
    calls.second += 1; return { done: "second" };
  } }));
  const model = scriptedModel({ id: "batch-model", turns: [
    { toolCalls: [{ id: "call-1", name: "first", arguments: {} }, { id: "call-2", name: "second", arguments: {} }] },
    "All done."
  ] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools, autoTracing: false } as never);
  const agentSpec = { id: "batcher", name: "Batcher", instructions: "Call both tools.", model: model.id, tools: ["first", "second"] };
  const agentFlow = {
    id: "batch-flow", name: "Batch flow", entryNodeIds: ["input"], outputNodeId: "output",
    nodes: [{ id: "input", kind: "input" }, { id: "agent", kind: "agent", config: { agent: agentSpec } }, { id: "output", kind: "output", config: { inputFrom: "agent" } }],
    edges: [{ id: "i-a", source: "input", target: "agent" }, { id: "a-o", source: "agent", target: "output" }]
  } as unknown as AgentWorkflow;
  const toolFlow: AgentWorkflow = {
    id: "tool-flow", name: "Tool flow", entryNodeIds: ["input"], outputNodeId: "output",
    nodes: [{ id: "input", kind: "input" }, { id: "t1", kind: "tool", config: { tool: "first", arguments: {} } },
      { id: "t2", kind: "tool", config: { tool: "second", arguments: {} } }, { id: "output", kind: "output", config: { inputFrom: "t2" } }],
    edges: [{ id: "i-1", source: "input", target: "t1" }, { id: "1-2", source: "t1", target: "t2" }, { id: "2-o", source: "t2", target: "output" }]
  };
  return { calls, held, runtime, agentSpec, agentFlow, toolFlow };
}

async function stores() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-attempt-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const one = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => one.close());
  const two = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
  cleanups.push(() => two.close());
  return { one, two };
}

async function run(options: { flag: boolean; flow: "agent" | "tool" }) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", options.flag ? "1" : "0"); // unset is on now: the off arm names =0
  const { one, two } = await stores();
  if (options.flag) {
    one.revisionOwnership.register(identity, 300_000);
    expect(one.revisionOwnership.activate(identity, 0, 1)).toBe(1);
  }
  const s = scene();
  const fixture = { workflow: options.flow === "agent" ? s.agentFlow : s.toolFlow, runnerOptions: { runtime: s.runtime, agents: [s.agentSpec] } };
  const handle = await startStudioServer({ fixture, devStore: one, ...(options.flag ? { runtime: identity, revisionDigest: "sha256:attempt-code" } : {}) } as never);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; s.held.open(); await handle.close().catch(() => undefined); } };
  cleanups.push(close);
  const client = new StudioClient({ baseUrl: handle.url, token: handle.token });
  const started = await client.run({ input: "go" }, { background: true });
  await s.held.reached;
  /** The other process takes the lease away while the first tool is still running. */
  const revoke = () => two.sqlite.prepare("UPDATE studio_runtime_leases SET phase = 'revoked' WHERE identity = ?").run(runtimeKey(identity));
  const settle = async () => {
    s.held.open();
    // A stale attempt can write nothing, not even its own end: wait for the server to have no attempt left, not for a status.
    await vi.waitFor(() => { expect(handle.pendingRunCount).toBe(0); }, { timeout: 5000 });
    return one.sqlite.prepare("SELECT status FROM studio_runs WHERE id = ?").get(started.id)?.status;
  };
  const checkpoints = () => Number(one.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_run_events WHERE run_id = ? AND kind = 'workflow.checkpointed'").get(started.id)?.n ?? 0);
  return { ...s, one, two, handle, client, started, revoke, settle, checkpoints, close };
}

describe("attempt dispatch and checkpoint fencing", () => {
  it("lease loss prevents stale checkpoints and new tool dispatch (model batch)", async () => {
    const f = await run({ flag: true, flow: "agent" });
    f.revoke();
    const status = await f.settle();
    expect(f.calls).toEqual({ first: 1, second: 0 });
    expect(status).not.toBe("succeeded");
  });

  it("(pinned, fenced at base) lease loss prevents new tool dispatch for tool steps", async () => {
    const f = await run({ flag: true, flow: "tool" });
    f.revoke();
    const status = await f.settle();
    expect(f.calls).toEqual({ first: 1, second: 0 });
    expect(status).not.toBe("succeeded");
  });

  it("(pinned, fenced at base) a stale attempt writes no checkpoint after its lease is lost", async () => {
    const f = await run({ flag: true, flow: "tool" });
    const before = f.checkpoints();
    f.revoke();
    await f.settle();
    expect(f.checkpoints()).toBe(before);
  });

  it("an attempt whose lease holds dispatches every tool call and succeeds (control)", async () => {
    const f = await run({ flag: true, flow: "agent" });
    expect(await f.settle()).toBe("succeeded");
    expect(f.calls).toEqual({ first: 1, second: 1 });
  });

  it("flag off: a lease taken away changes nothing for a run with no runtime identity", async () => {
    const f = await run({ flag: false, flow: "agent" });
    expect(await f.settle()).toBe("succeeded");
    expect(f.calls).toEqual({ first: 1, second: 1 });
  });

  // A worker has no database: its attempt asks the parent (the `attemptFence` call) before each tool call it dispatches.
  const workerAttempt = async (request: { fenced?: boolean }, fence: (calls: { first: number }) => Promise<null>) => {
    const s = scene();
    const fixture = { workflow: s.agentFlow, runnerOptions: { runtime: s.runtime, agents: [s.agentSpec] } };
    const asked = { count: 0 };
    const ctx = { fixtures: new Map([["batch-flow", fixture]]), sendEvent: async () => ({}), askTool: async () => ({ approved: false }),
      fence: async () => { asked.count += 1; return fence(s.calls); } };
    const running = executeWorkerAttempt(ctx as never, { attempt: `worker-${String(request.fenced)}-${Math.random().toString(36).slice(2)}`, entryId: "batch-flow", input: "go",
      context: {}, liveBreakpoints: false, ...request } as never);
    await s.held.reached; s.held.open();
    return { ...s, asked, run: await running };
  };

  it("a worker attempt under revision ownership asks the parent before each tool call, and stops before one the parent refuses", async () => {
    const holds = await workerAttempt({ fenced: true }, async () => null);
    expect(holds.asked.count).toBeGreaterThan(0);
    expect(holds.calls).toEqual({ first: 1, second: 1 });
    expect(holds.run.status).toBe("succeeded");
    const refused = await workerAttempt({ fenced: true }, async (calls) => { if (calls.first > 0) throw new Error("Revision ownership lost"); return null; });
    expect(refused.calls).toEqual({ first: 1, second: 0 });
    expect(refused.run.status).toBe("failed");
  });

  it("flag off: a worker attempt that is not fenced never asks the parent and runs every tool", async () => {
    const f = await workerAttempt({}, async () => { throw new Error("must not be asked"); });
    expect(f.asked.count).toBe(0);
    expect(f.calls).toEqual({ first: 1, second: 1 });
    expect(f.run.status).toBe("succeeded");
  });
});
