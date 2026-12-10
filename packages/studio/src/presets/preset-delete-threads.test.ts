// Deleting a preset together with the threads that used it (LangGraph assistants.delete with delete_threads), and the
// `preset` thread filter it is built on. Deterministic: persisted fixture runs over the real HTTP routes and SQLite store.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { registerLiveStudioServer } from "../runs/interrupted-recovery.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const AT = "2026-01-01T00:00:00.000Z";

async function fixture(identity: { mode: "serve"; deployment: null; authHandlers: boolean } = { mode: "serve", deployment: null, authHandlers: false }) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "preset-delete-"));
  const devStore = await StudioDevStore.open({ location: path.join(root, "runs.sqlite") });
  const workflow: AgentWorkflow = { id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }] };
  const server = await startStudioServer({ devStore, identity,
    project: { name: "preset-delete", root, source: "manifest", secretValues: [], entries: [{ id: "echo", kind: "workflow", label: "Echo",
      source: { module: "./echo.ts", export: "workflow" }, body: { workflow, agents: [], tools: [], fixture: { workflow } } }] } });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(root, { recursive: true, force: true }); });
  const call = (method: string, pathname: string, headers: Record<string, string> = {}) =>
    fetch(server.url + pathname, { method, headers: { authorization: `Bearer ${server.token}`, ...headers } });
  const preset = (id: string) => devStore.presets.create({ id, entryId: "echo", name: id, description: null, config: {}, note: null, makeDefault: false, at: AT });
  /** A thread with one fixture run that recorded `presetId` (none: a run without a preset). */
  const thread = (id: string, presetId: string | null, status: "succeeded" | "running" = "succeeded", metadata: Record<string, unknown> = {}) => {
    devStore.threads.create({ id, entryId: null, name: id, metadata, createdAt: AT, updatedAt: AT });
    const meta = presetId === null ? {} : { studioPreset: { id: presetId, name: presetId, version: 1, agents: {} } };
    devStore.index.start({ id: `run-${id}`, workflowId: "echo", traceId: "trace", executionId: `exec-${id}`, createdAt: AT, startedAt: AT, workflow,
      input: { metadata: meta }, steps: [], checkpoints: [], status },
      { pid: process.pid, server: "preset-delete", attempt: `attempt-${id}` });
    devStore.threads.link({ runId: `run-${id}`, threadId: id, entryId: null, createdAt: AT });
  };
  const listed = async (query: string) => ((await (await call("GET", `/studio/v1/threads?select=id${query}`)).json()) as { threads: Array<{ id: string }>; total: number });
  return { server, devStore, call, preset, thread, listed };
}
const threadIds = (store: StudioDevStore) => store.threads.list().map((row) => row.id).sort();

describe("GET /threads?preset= (deterministic)", () => {
  it("lists exactly the threads that ran with the preset, also after the preset is deleted", async () => {
    const { call, preset, thread, listed } = await fixture();
    preset("P"); preset("Q");
    thread("t-p1", "P"); thread("t-p2", "P"); thread("t-q", "Q"); thread("t-none", null);
    expect((await listed("&preset=P")).threads.map((t) => t.id).sort()).toEqual(["t-p1", "t-p2"]);
    expect((await listed("&preset=P")).total).toBe(2);
    expect((await call("DELETE", "/studio/v1/presets/P")).status).toBe(200);
    expect((await listed("&preset=P")).threads.map((t) => t.id).sort()).toEqual(["t-p1", "t-p2"]);
    expect((await listed("&preset=nobody")).threads).toEqual([]);
  });
  it("only narrows the principal scope: another principal's thread is never listed", async () => {
    const { call, preset, thread } = await fixture();
    preset("P"); preset("Q");
    thread("t-a2", "Q", "succeeded", { owner: "alice", "omega:stamped": ["owner"] });
    thread("t-a", "P", "succeeded", { owner: "alice", "omega:stamped": ["owner"] });
    thread("t-b", "P", "succeeded", { owner: "bob", "omega:stamped": ["owner"] });
    const response = await call("GET", "/studio/v1/threads?select=id&preset=P", { "x-omega-thread-scope": JSON.stringify({ owner: "alice" }) });
    expect(((await response.json()) as { threads: Array<{ id: string }> }).threads.map((t) => t.id)).toEqual(["t-a"]);
  });
  it("refuses an empty preset", async () => {
    const { call } = await fixture();
    expect((await call("GET", "/studio/v1/threads?preset=")).status).toBe(400);
  });
});

describe("DELETE /presets/{id}?deleteThreads= (deterministic)", () => {
  it("deletes exactly the preset's threads and the preset, and answers the pruned threads", async () => {
    const { call, devStore, preset, thread } = await fixture();
    preset("P"); preset("Q");
    thread("t-p1", "P"); thread("t-p2", "P"); thread("t-q", "Q"); thread("t-none", null);
    const response = await call("DELETE", "/studio/v1/presets/P?deleteThreads=true");
    expect(response.status).toBe(200);
    const body = await response.json() as { presetId: string; threads: { deleted: Array<{ threadId: string }>; skipped: unknown[]; prunedCount: number } };
    expect(body.presetId).toBe("P");
    expect(body.threads.deleted.map((d) => d.threadId).sort()).toEqual(["t-p1", "t-p2"]);
    expect(body.threads.skipped).toEqual([]);
    expect(body.threads.prunedCount).toBe(2);
    expect(threadIds(devStore)).toEqual(["t-none", "t-q"]);
    expect(devStore.presets.get("P")).toBeUndefined();
    expect(devStore.presets.get("Q")).toBeDefined();
  });
  it("skips a busy thread as thread_busy, keeps it, and still deletes the preset", async () => {
    const { call, devStore, preset, thread } = await fixture();
    const unregister = registerLiveStudioServer("preset-delete");
    cleanups.push(() => unregister());
    preset("P");
    thread("t-busy", "P", "running"); thread("t-idle", "P");
    const body = await (await call("DELETE", "/studio/v1/presets/P?deleteThreads=true")).json() as { threads: { deleted: Array<{ threadId: string }>; skipped: unknown[]; prunedCount: number } };
    expect(body.threads.deleted.map((d) => d.threadId)).toEqual(["t-idle"]);
    expect(body.threads.skipped).toEqual([{ threadId: "t-busy", code: "thread_busy" }]);
    expect(body.threads.prunedCount).toBe(1);
    expect(threadIds(devStore)).toEqual(["t-busy"]);
    expect(devStore.presets.get("P")).toBeUndefined();
  });
  it("answers today's body, with no threads field, without the flag or with false, and deletes no thread", async () => {
    for (const query of ["", "?deleteThreads=false"]) {
      const { call, devStore, preset, thread } = await fixture();
      preset("P"); thread("t-p", "P");
      const response = await call("DELETE", `/studio/v1/presets/P${query}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ presetId: "P", entryId: "echo", deletedVersions: 1, wasDefault: false });
      expect(threadIds(devStore)).toEqual(["t-p"]);
      expect(devStore.presets.get("P")).toBeUndefined();
    }
  });
  it("answers 404 for an unknown preset and touches no thread", async () => {
    const { call, devStore, preset, thread } = await fixture();
    preset("P"); thread("t-p", "P");
    const response = await call("DELETE", "/studio/v1/presets/ghost?deleteThreads=true");
    expect(response.status).toBe(404);
    expect(threadIds(devStore)).toEqual(["t-p"]);
    expect(devStore.presets.get("P")).toBeDefined();
  });
  it.each(["?deleteThreads=yes", "?deleteThreads=TRUE", "?deleteThreads=", "?other=1", "?deleteThreads=true&other=1", "?deleteThreads=true&deleteThreads=false"])(
    "answers 400 invalid_request for %s and deletes nothing", async (query) => {
      const { call, devStore, preset, thread } = await fixture();
      preset("P"); thread("t-p", "P");
      const response = await call("DELETE", `/studio/v1/presets/P${query}`);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
      expect(threadIds(devStore)).toEqual(["t-p"]);
      expect(devStore.presets.get("P")).toBeDefined();
    });
  it("writes one receipt per deleted thread and the deletePreset receipt", async () => {
    const { call, server, preset, thread } = await fixture();
    preset("P"); thread("t-p1", "P"); thread("t-p2", "P");
    await call("DELETE", "/studio/v1/presets/P?deleteThreads=true");
    const receipts = ((await (await call("GET", "/studio/v1/receipts")).json()) as { receipts: Array<{ action: string; operationId: string; threadId: string | null }> }).receipts;
    expect(receipts.filter((r) => r.action === "thread.delete").map((r) => r.threadId).sort()).toEqual(["t-p1", "t-p2"]);
    expect(receipts.filter((r) => r.operationId === "deletePreset")).toHaveLength(1);
    expect(server.url).toBeTruthy();
  });
  it("refuses deleteThreads=true with 403 forbidden when serve authorization handlers front Studio, and deletes nothing", async () => {
    const { call, devStore, preset, thread } = await fixture({ mode: "serve", deployment: null, authHandlers: true });
    preset("P"); thread("t-p", "P");
    const response = await call("DELETE", "/studio/v1/presets/P?deleteThreads=true");
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    expect(threadIds(devStore)).toEqual(["t-p"]);
    expect(devStore.presets.get("P")).toBeDefined();
    expect((await call("DELETE", "/studio/v1/presets/P")).status).toBe(200);
  });
});
