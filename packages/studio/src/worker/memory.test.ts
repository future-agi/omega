// Real host, worker-runtime dispatch, execution, JSON IPC and HTTP route; only process/bootstrap
// plumbing and project loading are replaced, following ipc.test.ts and worker-runtime-store-own-status.test.ts.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryMemoryStore, InMemoryTraceSink, inputStep, MemoryTenantScopeError, outputStep, tool, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import type { BootstrapHandoff } from "../boundary/contracts.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioParentIpc } from "./attempts.js";
import type { LoadedWorkerProject } from "./entries.js";
import { StudioWorkerHost } from "./host.js";
import { StudioIpc, type StudioIpcChannel } from "./ipc.js";
import type { StudioParentCalls, StudioParentNotices, StudioWorkerCalls, StudioWorkerNotices } from "./messages.js";
import { spawnStudioWorker } from "./spawn.js";
import { startWorkerRuntime } from "./worker-runtime.js";

const fixture = vi.hoisted(() => ({ channel: undefined as unknown, project: undefined as unknown }));
vi.mock("./spawn.js", () => ({ spawnStudioWorker: vi.fn() }));
vi.mock("./core-origin.js", () => ({
  hardenOmegaEntryPoint: vi.fn(),
  registerWorkerCore: () => ({ core: { origin: { mode: "embedded-bundle" } }, stop: vi.fn() })
}));
vi.mock("../module-scope.js", () => ({ importProjectDependencyWithAuthority: async () => [] }));
vi.mock("./project-core-entry-scope.js", () => ({
  withProjectCoreEntries: async (_target: unknown, load: (entries: string[]) => Promise<unknown>) => load([])
}));
vi.mock("../boundary/private-runtime-bridge.js", () => ({ openBootstrapSeam: () => ({}) }));
vi.mock("../boundary/protected-imports.js", () => ({ createProtectedImports: vi.fn() }));
vi.mock("../boundary/guarded-channel.js", () => ({ createGuardedChannel: () => fixture.channel }));
vi.mock("../boundary/lifecycle.js", () => ({
  createLifecycle: () => ({
    startPending: vi.fn(), startReturned: vi.fn(), publishReady: vi.fn(),
    reserveLoad: () => ({}), activate: vi.fn(), beginProjectLoad: vi.fn(),
    afterAwait: async (_ticket: unknown, _states: unknown, result: Promise<unknown>) => result,
    dispatch: (_ticket: unknown, action: () => unknown) => action(),
    assertLive: vi.fn(), assertServing: vi.fn(), view: () => ({ state: "PROJECT_LOADING" }),
    commitLoaded: vi.fn(), failLoad: vi.fn(), beginClose: () => ({}), drain: vi.fn()
  })
}));
vi.mock("./protected-entries.js", () => ({
  createProtectedWorkerEntries: () => ({ async loadWorkerProject() { return fixture.project; } })
}));
vi.mock("../boundary/protected-project-loader.js", () => ({ stopProtectedProjectBridges: vi.fn() }));

const unavailable = { available: false, reason: "This entry does not expose its memory store here." };
const earlierCode = { available: false, reason: "Your code was loaded again since this answer. Ask once more in this chat to see its memory here." };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

async function start(recordGeneration = true, existingRoot?: string) {
  const root = existingRoot ?? mkdtempSync(path.join(tmpdir(), "omega-worker-memory-"));
  if (existingRoot === undefined) cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const memory = new InMemoryMemoryStore();
  const remember = tool({
    name: "remember", description: "Remember a preference.", inputSchema: {},
    execute: async (_input, context) => {
      const record = await context.remember({ scope: "session", sessionId: context.sessionId,
        ...(context.userId === undefined ? {} : { ownerId: context.userId }),
        ...(context.workspaceId === undefined ? {} : { workspaceId: context.workspaceId }),
        content: "Prefers concise answers", tags: ["preference"], importance: 0.8, metadata: { source: "worker-tool" } });
      return { saved: record.id };
    }
  });
  const model = functionModel({ id: "worker-memory-deterministic", respond: async (request) =>
    request.messages.some((message) => message.role === "tool") ? "Remembered." :
      { content: "", toolCalls: [{ id: "remember-call", name: "remember", arguments: {} }] }
  });
  const helper = agent({ id: "memory-helper", name: "Helper", model: model.id, instructions: "Remember.", tools: [remember], memory: false });
  const definition = defineWorkflow({ id: "worker-memory", name: "Memory", steps: [inputStep("input"), agentStep("remember", helper), outputStep("output")],
    edges: [workflowEdge("input", "remember"), workflowEdge("remember", "output")] });
  const app = createOmega({ providers: [model], memory, trace: new InMemoryTraceSink() });
  const project: LoadedWorkerProject = {
    description: { name: "worker-memory", root, source: "manifest", secretValues: [], tracing: "off", entries: [{
      id: "native", kind: "workflow", label: "Native", source: { module: "./memory.ts", export: "workflow" },
      body: { workflow: definition.workflow, agents: [], tools: [], runnable: true }
    }] },
    fixtures: new Map([["native", { workflow: definition.workflow, definition: definition as never, app }]])
  };
  fixture.project = project;
  const requests: Array<{ m?: string; d?: unknown; id?: number }> = [];
  const replies: Array<{ t?: string; id?: number; d?: unknown }> = [];
  let generation = 0;
  vi.mocked(spawnStudioWorker).mockImplementation(async (_options, prepare) => {
    const parent = new EventEmitter() as EventEmitter & StudioIpcChannel;
    const worker = new EventEmitter() as EventEmitter & StudioIpcChannel;
    parent.send = (message, callback) => {
      const wire = JSON.parse(JSON.stringify(message)); requests.push(wire);
      setImmediate(() => worker.emit("message", wire)); callback?.(null); return true;
    };
    worker.send = (message, callback) => {
      const wire = JSON.parse(JSON.stringify(message)); replies.push(wire);
      setImmediate(() => parent.emit("message", wire)); callback?.(null); return true;
    };
    fixture.channel = Object.assign(worker, { publication: { beforeSuccess: vi.fn(), rejectPending: vi.fn(), beforeShutdownAck: vi.fn() } });
    const ipc: StudioParentIpc = new StudioIpc<StudioParentCalls, StudioWorkerCalls, StudioParentNotices, StudioWorkerNotices>(parent);
    prepare(ipc);
    // The runtime's process hooks must not terminate or harden Vitest's own process.
    const once = vi.spyOn(process, "once").mockReturnValue(process);
    const on = vi.spyOn(process, "on").mockReturnValue(process);
    try { await startWorkerRuntime({ packet: {} } as BootstrapHandoff); }
    finally { once.mockRestore(); on.mockRestore(); }
    const description = await ipc.call("load", { target: { kind: "project", path: root }, typescript: "none" });
    const child = Object.assign(parent, {
      pid: 50_000 + ++generation, connected: true, exitCode: null as number | null, signalCode: null,
      disconnect() { this.connected = false; this.exitCode = 0; parent.emit("close", 0, null); }, kill: vi.fn()
    });
    return { child: child as unknown as Awaited<ReturnType<typeof spawnStudioWorker>>["child"], ipc,
      ready: { pid: child.pid, node: process.version, inspector: null }, project: description };
  });
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root,
    workerEntry: "memory-test-worker", typescript: { loader: "none", execArgv: [] }, graceMs: 0 });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]!.body!.fixture!.app).not.toHaveProperty("runtime");
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  if (!recordGeneration) vi.spyOn(host, "onRunStarted").mockImplementation(() => () => undefined);
  const server = await startStudioServer({ devStore, dev: host });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { root, devStore, host, memory, server, requests, replies, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function run(client: StudioClient, sessionId?: string) {
  const thread = await client.createThread({ entryId: "native" });
  const result = await client.runOnThread(thread.id, { input: "Remember my preference", userId: "reader", workspaceId: "workspace",
    ...(sessionId === undefined ? {} : { sessionId }) });
  expect(result.status).toBe("succeeded");
  return { thread, run: result };
}

async function visible(client: StudioClient, runId: string) {
  const response = await client.getRunMemory(runId);
  expect(response.available, "worker memory must be reachable before testing lifecycle/error behavior").toBe(true);
  if (!response.available) throw new Error("Worker memory is unavailable");
  expect(response.records).toHaveLength(1);
  return response.records[0]!;
}

describe("Memory writes through a worker-backed Studio project", () => {
  it("offers only the scopes bound to the run identity", async () => {
    const { client } = await start();
    const selected = await run(client);
    expect(await client.getRunMemory(selected.run.id)).toMatchObject({ available: true, writableScopes: ["session", "user", "workspace"] });
  });

  it.each([undefined, "explicit-session"])("creates, supersedes and deletes memory through JSON IPC for session %s", async (sessionId) => {
    const { client, memory, requests, server } = await start();
    const selected = await run(client, sessionId);
    const other = await run(client);
    const response = await fetch(`${server.url}/studio/v1/runs/${selected.run.id}/memory`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: "  Keep this preference  ", tags: ["manual"] })
    });
    expect(response.status).toBe(201);
    const { record } = await response.json() as Awaited<ReturnType<StudioClient["createRunMemory"]>>;
    expect(record).toMatchObject({ scope: "session", content: "Keep this preference", tags: ["manual"] });
    expect((await memory.list()).find((item) => item.id === record.id)).toMatchObject({ sessionId: sessionId ?? selected.thread.id, ownerId: "reader", workspaceId: "workspace" });
    expect(await client.getRunMemory(selected.run.id)).toMatchObject({ records: expect.arrayContaining([{ ...record, changeable: true, shared: false }]) });
    const foreign = await client.getRunMemory(other.run.id);
    expect(foreign.available && foreign.records.some((item) => item.id === record.id)).toBe(false);
    const { record: edited } = await client.updateRunMemory(selected.run.id, record.id, { content: "Prefer detailed answers", tags: ["updated"] });
    expect(edited).toMatchObject({ content: "Prefer detailed answers", tags: ["updated"], metadata: { supersedes: [record.id] } });
    const listed = await client.getRunMemory(selected.run.id);
    expect(listed.available && listed.records).toContainEqual({ ...edited, changeable: true, shared: false });
    expect(listed.available && listed.records.some((item) => item.id === record.id)).toBe(false);
    expect(await client.deleteRunMemory(selected.run.id, edited.id)).toEqual({ deleted: true });
    const deleted = await client.getRunMemory(selected.run.id);
    expect(deleted.available && deleted.records.some((item) => item.id === edited.id)).toBe(false);
    const mutations = requests.filter((request) => request.m === "listMemory" && typeof request.d === "object" && request.d !== null && Object.hasOwn(request.d, "mutation"));
    expect(mutations.map((request) => request.d)).toEqual([
      { entryId: "native", identity: { sessionId: sessionId ?? selected.thread.id, ownerId: "reader", workspaceId: "workspace" }, mutation: { kind: "create", body: { scope: "session", content: "Keep this preference", tags: ["manual"] } } },
      { entryId: "native", identity: { sessionId: sessionId ?? selected.thread.id, ownerId: "reader", workspaceId: "workspace" }, mutation: { kind: "update", id: record.id, body: { content: "Prefer detailed answers", tags: ["updated"] } } },
      { entryId: "native", identity: { sessionId: sessionId ?? selected.thread.id, ownerId: "reader", workspaceId: "workspace" }, mutation: { kind: "delete", id: edited.id } }
    ]);
  });

  it.each([undefined, "own-org"])("refuses another org's record without writing for caller org %s", async (orgId) => {
    const { client, memory, devStore } = await start();
    const selected = await run(client);
    if (orgId !== undefined) {
      const get = devStore.index.get.bind(devStore.index);
      vi.spyOn(devStore.index, "get").mockImplementation((id) => {
        const indexed = get(id);
        return id === selected.run.id && indexed?.input !== undefined ? { ...indexed, input: { ...indexed.input, orgId } } : indexed;
      });
    }
    const foreign = await memory.put({ scope: "session", sessionId: selected.thread.id, ownerId: "reader", workspaceId: "workspace", orgId: "other-org", content: "Private preference", tags: [], importance: 0.5 });
    const before = await memory.list(), put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    await expect(client.updateRunMemory(selected.run.id, foreign.id, { content: "Not mine" })).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(client.deleteRunMemory(selected.run.id, foreign.id)).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(put).not.toHaveBeenCalled(); expect(deletion).not.toHaveBeenCalled(); expect(await memory.list()).toEqual(before);
  });

  it("creates only bound scopes and carries the run org into the worker store", async () => {
    const { client, memory, devStore } = await start();
    const selected = await run(client);
    const get = devStore.index.get.bind(devStore.index);
    vi.spyOn(devStore.index, "get").mockImplementation((id) => {
      const indexed = get(id);
      return id === selected.run.id && indexed?.input !== undefined ? { ...indexed, input: { ...indexed.input, orgId: "own-org" } } : indexed;
    });
    expect(await client.getRunMemory(selected.run.id)).toMatchObject({ writableScopes: ["session", "user", "workspace", "org"] });
    for (const scope of ["session", "user", "workspace", "org"] as const) {
      const { record } = await client.createRunMemory(selected.run.id, { content: "Organization preference", scope });
      expect((await memory.list()).find((item) => item.id === record.id)).toMatchObject({ orgId: "own-org", scope });
    }
    const put = vi.spyOn(memory, "put");
    await expect(client.createRunMemory(selected.run.id, { content: "Unbound", scope: "agent" })).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    expect(put).not.toHaveBeenCalled();
  });

  it.each(["omega-agent", "bridge"])("refuses writes to a %s entry inside the worker", async (kind) => {
    const { client, memory } = await start();
    const selected = await run(client), record = await visible(client, selected.run.id);
    await expect(client.createRunMemory(selected.run.id, { content: "Writable control" })).resolves.toMatchObject({ record: { content: "Writable control" } });
    const project = fixture.project as LoadedWorkerProject;
    Object.defineProperty(project.description.entries[0]!, "kind", { value: kind });
    const put = vi.spyOn(memory, "put"), deletion = vi.spyOn(memory, "delete");
    expect(await client.getRunMemory(selected.run.id)).toEqual(unavailable);
    await expect(client.createRunMemory(selected.run.id, { content: "Unavailable" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable" });
    await expect(client.updateRunMemory(selected.run.id, record.id, { content: "Unavailable" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable" });
    await expect(client.deleteRunMemory(selected.run.id, record.id)).rejects.toMatchObject({ status: 409, code: "memory_unavailable" });
    expect(put).not.toHaveBeenCalled(); expect(deletion).not.toHaveBeenCalled();
  });

  it("preserves tenant-scope errors as typed create and update refusals", async () => {
    const { client, memory } = await start();
    const selected = await run(client), record = await visible(client, selected.run.id);
    vi.spyOn(memory, "put").mockRejectedValue(new MemoryTenantScopeError("Private store detail"));
    await expect(client.createRunMemory(selected.run.id, { content: "Preference" })).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    await expect(client.updateRunMemory(selected.run.id, record.id, { tags: ["updated"] })).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("refuses every write from an old run and a retained app after replacement without IPC", async () => {
    const { client, host, requests, memory } = await start();
    const selected = await run(client), record = await visible(client, selected.run.id);
    const oldApp = host.project.entries[0]!.body!.fixture!.app as unknown as {
      writeMemory(identity: { sessionId: string }, mutation: { kind: "create"; body: { content: string } }): Promise<unknown>;
    };
    await host.reload(["memory.ts"]);
    const before = await memory.list(), calls = requests.length;
    await expect(client.createRunMemory(selected.run.id, { content: "Stale" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable", message: earlierCode.reason });
    await expect(client.updateRunMemory(selected.run.id, record.id, { content: "Stale" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable", message: earlierCode.reason });
    await expect(client.deleteRunMemory(selected.run.id, record.id)).rejects.toMatchObject({ status: 409, code: "memory_unavailable" });
    await expect(oldApp.writeMemory({ sessionId: selected.thread.id }, { kind: "create", body: { content: "Stale" } })).rejects.toMatchObject({ status: 409, code: "memory_unavailable" });
    expect(requests).toHaveLength(calls); expect(await memory.list()).toEqual(before);
    const current = await run(client);
    await expect(client.createRunMemory(current.run.id, { content: "Current" })).resolves.toMatchObject({ record: { content: "Current" } });
  });

  it("refuses writes when a reopened host repeats the generation number", async () => {
    const first = await start();
    const selected = await run(first.client), record = await visible(first.client, selected.run.id);
    await expect(first.client.createRunMemory(selected.run.id, { content: "Writable control" })).resolves.toMatchObject({ record: { content: "Writable control" } });
    await first.server.close(); await first.host.close(); first.devStore.close();
    const reopened = await start(true, first.root), calls = reopened.requests.length;
    await expect(reopened.client.createRunMemory(selected.run.id, { content: "Stale" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable", message: earlierCode.reason });
    await expect(reopened.client.updateRunMemory(selected.run.id, record.id, { content: "Stale" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable", message: earlierCode.reason });
    await expect(reopened.client.deleteRunMemory(selected.run.id, record.id)).rejects.toMatchObject({ status: 409, code: "memory_unavailable" });
    expect(reopened.requests).toHaveLength(calls);
  });

  it("does not acknowledge an in-flight write after its worker is replaced", async () => {
    const { client, host, memory } = await start();
    const selected = await run(client);
    expect(await client.getRunMemory(selected.run.id)).toMatchObject({ writableScopes: ["session", "user", "workspace"] });
    let entered!: () => void, finish!: () => void;
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    const put = memory.put.bind(memory);
    vi.spyOn(memory, "put").mockImplementation(async (record) => { entered(); await blocked; return put(record); });
    const pending = client.createRunMemory(selected.run.id, { content: "Pending" }).then(() => null, (error: unknown) => error);
    await writing;
    try {
      await host.reload(["memory.ts"]); finish();
      expect(await pending).toMatchObject({ status: 409, code: "memory_unavailable" });
    } finally { finish(); }
  });

  it("masks a worker write failure without retrying it", async () => {
    const { client, memory } = await start();
    const selected = await run(client), put = vi.spyOn(memory, "put").mockRejectedValue(new Error("Private worker store failure"));
    await expect(client.createRunMemory(selected.run.id, { content: "Preference" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable", message: unavailable.reason });
    expect(put).toHaveBeenCalledOnce();
  });
});

describe("GET run memory through a worker-backed Studio project", () => {
  it("MEM2 lists a record written during a worker run with the thread session fallback", async () => {
    const { client, requests } = await start();
    const selected = await run(client);
    expect(await visible(client, selected.run.id)).toMatchObject({ scope: "session", content: "Prefers concise answers", tags: ["preference"] });
    expect(requests.filter((request) => request.m === "listMemory").map((request) => request.d)).toEqual([
      { entryId: "native", identity: { sessionId: selected.thread.id, ownerId: "reader", workspaceId: "workspace" } }
    ]);
  });

  it("MEM2 carries the explicit session identity and filters unrelated records inside the worker", async () => {
    const { client, memory } = await start();
    const selected = await run(client, "explicit-session");
    const shown = await visible(client, selected.run.id);
    const saved = (await memory.list("session", { identity: { sessionId: "explicit-session", ownerId: "reader", workspaceId: "workspace" } }))[0]!;
    vi.spyOn(memory, "list").mockResolvedValue([saved, ...[
      { sessionId: selected.thread.id }, { sessionId: "other-session" }, { ownerId: "other-user" }, { workspaceId: "other-workspace" }, { orgId: "other-org" }
    ].map((identity, index) => ({ ...saved, ...identity, id: `foreign-${index}` }))]);
    expect(await client.getRunMemory(selected.run.id)).toEqual({ available: true, records: [shown], writableScopes: ["session", "user", "workspace"] });
  });

  it("MEM2 caps the worker reply at 200 newest records before crossing IPC", async () => {
    const { client, memory, requests, replies } = await start();
    const selected = await run(client);
    await visible(client, selected.run.id);
    const saved = (await memory.list("session", { identity: { sessionId: selected.thread.id, ownerId: "reader", workspaceId: "workspace" } }))[0]!;
    const records = Array.from({ length: 205 }, (_, index) => ({ ...saved, id: `record-${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() }));
    vi.spyOn(memory, "list").mockResolvedValue(records);
    const response = await client.getRunMemory(selected.run.id);
    expect(response.available && response.records.map((record) => record.id)).toEqual(Array.from({ length: 200 }, (_, index) => `record-${204 - index}`));
    const request = requests.filter((item) => item.m === "listMemory").at(-1)!;
    expect(replies.find((item) => item.t === "ok" && item.id === request.id)?.d).toEqual(response.available ? { available: true, records: response.records } : response);
    expect(records[0]!.id).toBe("record-0");
    expect(records).toHaveLength(205);
  });

  it("MEM2 returns unavailable when the bound worker generation is gone", async () => {
    const { client, host, requests } = await start();
    const selected = await run(client);
    await visible(client, selected.run.id);
    const calls = requests.filter((request) => request.m === "listMemory").length;
    await host.close();
    expect(await client.getRunMemory(selected.run.id)).toEqual(unavailable);
    expect(requests.filter((request) => request.m === "listMemory")).toHaveLength(calls);
  });

  it("MEM2 returns unavailable for the old run after a replacement refreshes the server project", async () => {
    const { client, host, requests } = await start();
    const selected = await run(client);
    await visible(client, selected.run.id);
    const calls = requests.filter((request) => request.m === "listMemory").length;
    const oldApp = host.project.entries[0]!.body!.fixture!.app as unknown as { listMemory(identity: { sessionId: string }): Promise<unknown> };
    await host.reload(["memory.ts"]);
    expect(host.info().generation).toBe(2);
    expect(await oldApp.listMemory({ sessionId: selected.thread.id })).toEqual(unavailable);
    expect(await client.getRunMemory(selected.run.id)).toEqual(earlierCode);
    expect(requests.filter((request) => request.m === "listMemory")).toHaveLength(calls);
    const current = await run(client);
    await visible(client, current.run.id);
  });

  it("MEM2 rejects an old run without memory RPC after a second host reopens the same database", async () => {
    const first = await start();
    const selected = await run(first.client, "persisted-session");
    await visible(first.client, selected.run.id);
    expect(first.host.info().generation).toBe(1);
    await first.server.close();
    await first.host.close();
    first.devStore.close();

    const reopened = await start(true, first.root);
    expect(reopened.host.info().generation).toBe(1);
    expect(reopened.devStore.runGraphs.get(selected.run.id)?.generation).toBe(1);
    expect(await reopened.client.getRunMemory(selected.run.id)).toEqual(earlierCode);
    expect(reopened.requests.filter((request) => request.m === "listMemory")).toEqual([]);
    const current = await run(reopened.client, "persisted-session");
    await visible(reopened.client, current.run.id);
  });

  it("MEM2 rejects legacy run graphs without a host epoch before issuing memory RPC", async () => {
    const { client, devStore, requests } = await start();
    const selected = await run(client);
    await visible(client, selected.run.id);
    const calls = requests.filter((request) => request.m === "listMemory").length;
    const legacy = { ...devStore.runGraphs.get(selected.run.id)! };
    Reflect.deleteProperty(legacy, "hostEpoch");
    vi.spyOn(devStore.runGraphs, "get").mockReturnValue(legacy);
    expect(await client.getRunMemory(selected.run.id)).toEqual(earlierCode);
    expect(requests.filter((request) => request.m === "listMemory")).toHaveLength(calls);
  });

  it("MEM2 returns unavailable when the run has no recorded worker generation", async () => {
    const control = await start();
    const selected = await run(control.client);
    await visible(control.client, selected.run.id);
    const untracked = await start(false);
    const missing = await run(untracked.client);
    expect(await untracked.client.getRunMemory(missing.run.id)).toEqual(unavailable);
    expect(untracked.requests.filter((request) => request.m === "listMemory")).toEqual([]);
  });

  it("MEM2 discards an in-flight memory reply after the worker generation changes", async () => {
    const { client, memory, host } = await start();
    const selected = await run(client);
    await visible(client, selected.run.id);
    let entered!: () => void;
    const listing = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const blocked = new Promise<never[]>((resolve) => { release = () => resolve([]); });
    vi.spyOn(memory, "list").mockImplementation(() => { entered(); return blocked; });
    const pending = client.getRunMemory(selected.run.id);
    await listing;
    try {
      await host.reload(["memory.ts"]);
      release();
      expect(await pending).toEqual(unavailable);
    } finally { release(); }
  });

  it("MEM2 converts worker store errors to the calm unavailable response without leaking internals", async () => {
    const { client, memory } = await start();
    const selected = await run(client);
    await visible(client, selected.run.id);
    vi.spyOn(memory, "list").mockRejectedValue(new Error("private worker database failure"));
    expect(await client.getRunMemory(selected.run.id)).toEqual(unavailable);
  });
});
