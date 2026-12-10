// The admission ticket is consumed by Studio at acceptance, in the transaction that links the run, not from response
// headers (a synchronous start would hold it for the whole run, and a caller that disconnects would leave it pending).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentWorkflow } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { issueAdmissionTicket, pendingAdmissionTickets, REVISION_TICKET_HEADER, settleAdmissionTicket } from "../store/revision-tickets.js";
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


describe("Studio consumes the admission ticket at acceptance", () => {
  const next: RuntimeIdentity = { ...identity, revision: 2, runtimeId: "two", incarnation: "boot-2" };
  /** A request carrying the front's ticket header, as the front forwards it. */
  const withTicket = (requestId: string): typeof fetch => (url, init) => { const headers = new Headers(init?.headers); headers.set(REVISION_TICKET_HEADER, requestId); return fetch(url, { ...init, headers }); };
  const ticket = (f: Awaited<ReturnType<typeof boot>>, requestId: string) => {
    issueAdmissionTicket(f.store.sqlite, { deploymentId: identity.deploymentId, requestId, runtime: identity, bodyTimeoutMs: 60_000 });
    return () => f.store.sqlite.prepare("SELECT state FROM studio_admission_tickets WHERE request_id = ?").get(requestId)?.state;
  };

  it("a synchronous run start consumes its ticket at acceptance, so a cutover is not blocked for the run's length", async () => {
    const f = await boot();
    const state = ticket(f, "req-sync");
    const client = new StudioClient({ baseUrl: f.handle.url, token: f.handle.token, fetch: withTicket("req-sync") });
    const running = client.run({ input: "go" }).catch(() => undefined);
    await f.s.reached; // the run is executing and the request is still open
    expect(state()).toBe("consumed");
    f.store.revisionOwnership.register(next, 300_000);
    expect(f.store.revisionOwnership.activate(next, 1, 1)).toBe(2);
    f.s.open();
    await running;
  }, 30_000);

  it("a caller that disconnects after acceptance leaves no pending ticket", async () => {
    const f = await boot();
    const state = ticket(f, "req-gone");
    const controller = new AbortController();
    const sent = fetch(`${f.handle.url}/studio/v1/runs`, { method: "POST", signal: controller.signal, body: JSON.stringify({ input: "go" }),
      headers: { authorization: `Bearer ${f.handle.token}`, "content-type": "application/json", [REVISION_TICKET_HEADER]: "req-gone" } }).catch(() => undefined);
    await f.s.reached;
    controller.abort();
    await sent;
    expect(state()).toBe("consumed");
    expect(pendingAdmissionTickets(f.store.sqlite, identity.deploymentId)).toEqual([]);
    f.s.open();
  }, 30_000);

  it("a run start that fails before acceptance cancels its ticket (control: Studio leaves it for the front's cancellation)", async () => {
    const f = await boot();
    const state = ticket(f, "req-bad");
    const response = await fetch(`${f.handle.url}/studio/v1/runs`, { method: "POST", body: "{",
      headers: { authorization: `Bearer ${f.handle.token}`, "content-type": "application/json", [REVISION_TICKET_HEADER]: "req-bad" } });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(state()).toBe("pending"); // never consumed by Studio; the front cancels it from this refusal
    expect(settleAdmissionTicket(f.store.sqlite, { deploymentId: identity.deploymentId, requestId: "req-bad", accepted: false })).toBe(true);
    expect(state()).toBe("cancelled");
  });
});
