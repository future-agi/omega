// A finished run settles its accepted work, and the durable thread row carries the real run id. Behind
// revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) with a runtime identity. The thread row is still released at the run's first event (or when it
// is queued); only the accepted-work row waits for the run's end.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentWorkflow } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { reserveRevisionWork, readRevisionWork, settleRevisionWork } from "../store/revision-work.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const identity: RuntimeIdentity = { deploymentId: "settle-deployment", revision: 1, runtimeId: "one", incarnation: "boot-1" };

/** One tool that blocks until the test opens its gate; a one-node tool flow around it. */
function scene() {
  let open!: () => void, entered!: () => void;
  const released = new Promise<void>((resolve) => { open = resolve; });
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "hold", description: "Hold.", inputSchema: { type: "object" }, async execute() { entered(); await released; return { done: true }; } }));
  const model = scriptedModel({ id: "settle-model", turns: ["unused"] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools, autoTracing: false } as never);
  const workflow: AgentWorkflow = {
    id: "settle-flow", name: "Settle flow", entryNodeIds: ["input"], outputNodeId: "output",
    nodes: [{ id: "input", kind: "input" }, { id: "t1", kind: "tool", config: { tool: "hold", arguments: {} } }, { id: "output", kind: "output", config: { inputFrom: "t1" } }],
    edges: [{ id: "i-1", source: "input", target: "t1" }, { id: "1-o", source: "t1", target: "output" }]
  };
  return { open, reached, fixture: { workflow, runnerOptions: { runtime } } };
}

async function boot(flag = true) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", flag ? "1" : "0"); // unset is on now: the off arm names =0
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-settle-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  if (flag) {
    store.revisionOwnership.register(identity, 300_000);
    expect(store.revisionOwnership.activate(identity, 0, 1)).toBe(1);
  }
  const s = scene();
  const handle = await startStudioServer({ fixture: s.fixture, devStore: store, ...(flag ? { runtime: identity, revisionDigest: "sha256:settle-code" } : {}) } as never);
  cleanups.push(async () => { s.open(); await handle.close().catch(() => undefined); });
  const client = new StudioClient({ baseUrl: handle.url, token: handle.token });
  const work = (runId: string) => readRevisionWork(store.sqlite, runId);
  const status = (runId: string) => store.sqlite.prepare("SELECT status FROM studio_runs WHERE id = ?").get(runId)?.status;
  /** A run that waits one second before it starts: accepted as queued work, then run. */
  const queued = async (thread = true) => {
    const id = thread ? (await client.createThread({})).id : undefined;
    const run = thread ? await client.runOnThread(id!, { input: "go", afterSeconds: 1 }, { background: true }) : await client.run({ input: "go", afterSeconds: 1 }, { background: true });
    return { threadId: id, runId: run.id };
  };
  return { store, handle, client, s, work, status, queued };
}

describe("settle accepted work at the end of its run", () => {
  it("a terminal run settles its accepted work", async () => {
    const f = await boot();
    const { runId } = await f.queued();
    expect(f.work(runId)).toMatchObject({ state: "queued", terminalAt: null });
    f.s.open();
    await vi.waitFor(() => { expect(f.status(runId)).toBe("succeeded"); }, { timeout: 15_000 });
    await vi.waitFor(() => { expect(f.handle.pendingRunCount).toBe(0); }, { timeout: 5000 });
    expect(f.work(runId)).toMatchObject({ state: "terminal" });
    expect(f.work(runId)?.terminalAt).toBeGreaterThan(0);
  }, 30_000);

  it("a cancelled run settles its accepted work as cancelled", async () => {
    const f = await boot();
    const { runId } = await f.queued();
    await f.s.reached;
    await f.client.cancel(runId);
    f.s.open();
    await vi.waitFor(() => { expect(f.status(runId)).toBe("cancelled"); }, { timeout: 15_000 });
    await vi.waitFor(() => { expect(f.handle.pendingRunCount).toBe(0); }, { timeout: 5000 });
    expect(f.work(runId)).toMatchObject({ state: "cancelled" });
  }, 30_000);

  it("the durable thread row names the real run id once the run is recorded", async () => {
    const f = await boot();
    const seen: Array<{ linked: string; rows: unknown[] }> = [];
    const link = f.store.threads.link.bind(f.store.threads);
    vi.spyOn(f.store.threads, "link").mockImplementation((input) => {
      seen.push({ linked: input.runId, rows: f.store.sqlite.prepare("SELECT run_id, attempt_id FROM studio_thread_admission").all().map((row) => ({ ...row })) });
      return link(input);
    });
    f.s.open();
    const thread = await f.client.createThread({});
    const run = await f.client.runOnThread(thread.id, { input: "go" }, { background: true });
    await vi.waitFor(() => { expect(f.status(run.id)).toBe("succeeded"); }, { timeout: 15_000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.rows).toEqual([{ run_id: run.id, attempt_id: run.id }]);
    // The hold is still released at the first event, not held to the end of the run.
    expect(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_thread_admission").get()?.n).toBe(0);
  }, 30_000);

  it("binding a held thread row to its run keeps it releasable by that run's release", async () => {
    const f = await boot();
    const release = await admitOnThread(f.store, "thread-1", identity);
    (release as unknown as { bind(runId: string): void }).bind("run-real");
    expect(f.store.sqlite.prepare("SELECT run_id, attempt_id FROM studio_thread_admission").all().map((row) => ({ ...row }))).toEqual([{ run_id: "run-real", attempt_id: "run-real" }]);
    release();
    expect(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_thread_admission").get()?.n).toBe(0);
  });

  it("settle refuses a caller without a live lease", async () => {
    const f = await boot();
    reserveRevisionWork(f.store.sqlite, { deploymentId: identity.deploymentId, runId: "run-1", runtime: identity, admittedGeneration: 1, attemptId: "run-1",
      request: { input: "hi" }, revisionDigest: "sha256:abc" });
    const stranger: RuntimeIdentity = { ...identity, revision: 9, runtimeId: "stranger", incarnation: "boot-9" };
    expect(() => settleRevisionWork(f.store.sqlite, "run-1", "run-1", "terminal", stranger)).toThrow("Revision ownership lost");
    f.store.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
    expect(() => settleRevisionWork(f.store.sqlite, "run-1", "run-1", "terminal", identity)).toThrow("Revision ownership lost");
    expect(f.work("run-1")).toMatchObject({ state: "queued", terminalAt: null });
  });

  it("(control) settle with a live lease ends the work", async () => {
    const f = await boot();
    reserveRevisionWork(f.store.sqlite, { deploymentId: identity.deploymentId, runId: "run-1", runtime: identity, admittedGeneration: 1, attemptId: "run-1",
      request: { input: "hi" }, revisionDigest: "sha256:abc" });
    expect(settleRevisionWork(f.store.sqlite, "run-1", "run-1", "terminal", identity)).toBe(true);
    expect(f.work("run-1")).toMatchObject({ state: "terminal" });
  });

  it("(control) flag off: no work row is written and nothing settles", async () => {
    const f = await boot(false);
    f.s.open();
    const { runId } = await f.queued(false);
    await vi.waitFor(() => { expect(f.status(runId)).toBe("succeeded"); }, { timeout: 15_000 });
    expect(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_work").get()?.n).toBe(0);
    expect(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_thread_admission").get()?.n).toBe(0);
  }, 30_000);
});
