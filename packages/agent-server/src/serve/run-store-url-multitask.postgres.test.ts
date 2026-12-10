// With `--run-store-url`, the multitask strategy of a thread run start sees the thread's busy runs in
// Postgres, and run delete removes the run from Postgres. The Postgres cases run only when
// OMEGA_TEST_POSTGRES_URL names a database; without it they are reported skipped, not green. The URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStudioRunStoreUrl, StudioDevStore, type StudioRunStoreUrlStores } from "@omega/studio";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const NOW = "2026-10-13T00:00:00.000Z";
const handles: AgentServerHandle[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-multitask-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as unknown as { dropPostgresStudioRunStoreSchema(url: string, schema: string): Promise<void> };
  await testing.dropPostgresStudioRunStoreSchema(url!, "omega_studio");
}

async function until(done: () => boolean | Promise<boolean>, label: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function openDevStore(): Promise<{ devStore: StudioDevStore; external: StudioRunStoreUrlStores }> {
  const external = await openStudioRunStoreUrl(url!);
  const devStore = await StudioDevStore.open({
    location: path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`), runs: external.runs,
    runStore: {
      index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
      writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, close: () => external.close()
    }
  });
  cleanups.push(() => devStore.close());
  return { devStore, external };
}

async function serve(options: Partial<AgentServerOptions> = {}) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, ...options } as AgentServerOptions);
  handles.push(handle);
  const call = (method: string, pathname: string, body?: unknown) => fetch(`${handle.url}${pathname}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { handle, call };
}

describe.skipIf(url === undefined || url === "")("run start strategy and run delete on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("multitask reject: on a URL a thread's running run linked in Postgres makes the thread busy and reject answers 409 thread_busy", async () => {
    const { devStore, external } = await openDevStore();
    await devStore.records.threads.create({ id: "thread_busy", entryId: "greet", name: "busy", metadata: {}, createdAt: NOW, updatedAt: NOW });
    // A running run on the thread exists in Postgres only (owned by another server); the local SQLite file has no row.
    const owner = { pid: process.pid, server: "multitask-test", attempt: "attempt_1" };
    await external.store.index.start({
      id: "run_busy", workflowId: "greet", traceId: "", executionId: "run_busy", createdAt: NOW, startedAt: NOW,
      workflow: { id: "greet", name: "Greet", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: { input: { name: "Ada" } }, steps: [], checkpoints: []
    }, owner);
    await external.store.threads.link({ runId: "run_busy", threadId: "thread_busy", entryId: "greet", createdAt: NOW });
    // The thread run start route looks the thread up in the local file first (a separate surface), so drive the
    // multitask strategy itself, as the run start calls it, over the Postgres-backed dev store.
    const multitask = await import(new URL("../../../studio/dist/runs/multitask.js", import.meta.url).href) as {
      busyRunsOf(state: unknown, threadId: string): Promise<string[]>;
      applyMultitaskStrategy(state: unknown, threadId: string, strategy: string): Promise<unknown>;
    };
    const state = { devStore, reads: { registry: { active: new Map() } } };
    expect(await multitask.busyRunsOf(state, "thread_busy")).toEqual(["run_busy"]);
    await expect(multitask.applyMultitaskStrategy(state, "thread_busy", "reject")).rejects.toMatchObject({ code: "thread_busy", status: 409 });
  });

  it("run delete: DELETE of a finished run on a URL deletes it from Postgres, without naming the URL", async () => {
    const { call } = await serve({ runStoreUrl: url! });
    const started = await call("POST", "/studio/v1/runs", { entry: "greet", input: { name: "Ada" } });
    expect(started.status).toBeLessThan(300);
    const runId = (await started.json() as { id: string }).id;
    await until(async () => {
      const read = await call("GET", `/studio/v1/runs/${runId}`);
      return (await read.json() as { status?: string }).status === "succeeded";
    }, "the run to finish");
    const response = await call("DELETE", `/studio/v1/runs/${runId}`);
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain(url!);
    expect((await call("GET", `/studio/v1/runs/${runId}`)).status).toBe(404);
  });
});
