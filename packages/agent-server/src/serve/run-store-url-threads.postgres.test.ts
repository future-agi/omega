// `omega serve --run-store-url`: the thread routes (create, list, read, update, state, history)
// answer from Postgres, not from the empty local SQLite file. Two servers with their own SQLite files share one
// database, so B can only know A's threads and links through Postgres. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-threads-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function testing() {
  const mod = await import("@omega/studio/testing") as Record<string, unknown>;
  return { drop: mod.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void> };
}

async function serve() {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url! } as AgentServerOptions);
  handles.push(handle);
  return new StudioClient({ baseUrl: handle.url, token });
}

/** A run on server `a`, linked to `threadId` in Postgres directly (the run start's own link is another step). */
async function linkedRun(a: StudioClient, threadId: string) {
  const run = await a.run({ entry: "greet", input: { name: "Ada" } });
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => { query(text: string, values: unknown[]): Promise<unknown>; end(): Promise<void> } };
  const pool = new Pool({ connectionString: url! });
  try { await pool.query(`UPDATE ${SCHEMA}.studio_run_links SET thread_id = $1, entry_id = 'greet' WHERE run_id = $2`, [threadId, run.id]); } finally { await pool.end(); }
  return run;
}

describe.skipIf(url === undefined || url === "")("thread routes on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await (await testing()).drop(url!, SCHEMA); });

  it("thread list and a thread's runs on a URL answer from Postgres", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.createThread({ name: "pg-thread" });
    const run = await linkedRun(a, thread.id);
    const listed = await b.listThreads();
    expect(listed.threads.map((item) => item.id)).toContain(thread.id);
    expect(listed.threads.find((item) => item.id === thread.id)?.runs.map((r) => r.id)).toEqual([run.id]);
    const read = await b.getThread(thread.id);
    expect(read).toMatchObject({ id: thread.id, name: "pg-thread" });
    expect(read.runs.map((r) => r.id)).toEqual([run.id]);
  });

  it("thread create, rename and replayed create on a URL are stored in Postgres", async () => {
    const a = await serve(), b = await serve();
    const first = await a.createThread({ name: "one" }, "key-threads-1");
    const replay = await a.createThread({ name: "one" }, "key-threads-1");
    expect(replay.id).toBe(first.id);
    expect((await b.listThreads()).threads.filter((item) => item.id === first.id)).toHaveLength(1);
    await b.updateThread(first.id, { name: "two" });
    expect((await a.getThread(first.id)).name).toBe("two");
    await expect(a.createThread({ threadId: first.id })).rejects.toMatchObject({ status: 409 });
  });

  it("thread state and history on a URL read the thread's runs from Postgres", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.createThread({});
    const run = await linkedRun(a, thread.id);
    const state = await b.threadState(thread.id);
    expect(state.runId).toBe(run.id);
    expect(state.state).not.toBeNull();
    expect((await b.threadHistory(thread.id)).items.length).toBeGreaterThan(0);
  });

  it("a thread created on a URL is found by a run on that thread, on the server that created it and on another", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.createThread({});
    const first = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    expect(first.status).toBe("succeeded");
    const second = await b.runOnThread(thread.id, { entry: "greet", input: { name: "Bea" } });
    expect(second.status).toBe("succeeded");
    expect((await b.getThread(thread.id)).runs.map((r) => r.id).sort()).toEqual([first.id, second.id].sort());
  });

  it("a thread id deleted on a URL is refused by a run that would create it", async () => {
    const a = await serve();
    // The deleted id is in Postgres only (an expired thread swept on another server records it there); the local file has none.
    const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => { query(text: string, values: unknown[]): Promise<unknown>; end(): Promise<void> } };
    const pool = new Pool({ connectionString: url! });
    try { await pool.query(`INSERT INTO ${SCHEMA}.studio_deleted_thread_ids (thread_id, deleted_at) VALUES ($1, $2)`, ["thread-gone", new Date().toISOString()]); }
    finally { await pool.end(); }
    await expect(a.runOnThread("thread-gone", { entry: "greet", input: { name: "Ada" }, ifNotExists: "create" })).rejects.toMatchObject({ status: 409 });
    expect((await a.listThreads()).threads.map((item) => item.id)).not.toContain("thread-gone");
  });

  it("a thread imported on a URL is stored in Postgres, with its run links, and read on another server", async () => {
    const a = await serve(), b = await serve();
    const checkpoint = { id: "c", phase: "finished", superstep: 0, createdAt: "2026-11-19T10:00:00.000Z", completedNodeIds: [],
      scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} };
    const imported = await a.importThread({ entryId: "greet", name: "imported", source: { url: "https://agents.example.com", threadId: "remote-1" },
      runs: [{ runId: "remote-run", checkpoints: [checkpoint] }] } as unknown as Parameters<StudioClient["importThread"]>[0]);
    const read = await b.getThread(imported.id);
    expect(read).toMatchObject({ id: imported.id, name: "imported" });
    const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => { query(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
    const pool = new Pool({ connectionString: url! });
    try {
      expect((await pool.query(`SELECT run_id FROM ${SCHEMA}.studio_run_links WHERE thread_id = $1`, [imported.id])).rows).toHaveLength(1);
    } finally { await pool.end(); }
  });

  it("a thread created on a URL shows its chat on another server", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.createThread({});
    const run = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    expect(run.status).toBe("succeeded");
    const chat = await b.chat(thread.id);
    expect(chat.threadId).toBe(thread.id);
  });
});
