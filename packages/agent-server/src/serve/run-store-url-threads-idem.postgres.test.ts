// `omega serve --run-store-url`: thread delete with an Idempotency-Key deletes in Postgres and the thread is gone on another
// server, while a replayed thread create keeps its Postgres idempotency record (a control), and run deletion
// authorization does not read the local SQLite studio_run_deletions table, which is not written on a URL. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import type { ServeAuthRequest } from "./auth/actions.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const NOW = "2026-01-01T00:00:00.000Z";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-threads-idem-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

/** A second connection to the same Postgres schema, to plant a thread the serve process did not write. */
async function plantThread(threadId: string): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  const seed = await (testing.createPostgresStudioRunStore as (url: string) => Promise<{
    threads: { create(row: unknown): Promise<unknown> }; close(): Promise<void>;
  }>)(url!);
  try {
    await seed.threads.create({ id: threadId, entryId: "greet", name: "pg only", metadata: { owner: "alice", "omega:stamped": ["owner"] }, createdAt: NOW, updatedAt: NOW });
  } finally { await seed.close(); }
}

async function serve(options: { readonly auth?: AgentServerOptions["auth"] } = {}) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url!, ...options } as AgentServerOptions);
  handles.push(handle);
  return { handle, token, storePath, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe.skipIf(url === undefined || url === "")("thread delete idempotency and run deletion auth on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("thread delete with an Idempotency-Key on a URL deletes the thread on every server; a replayed create on a second server returns the first thread", async () => {
    const a = await serve(), b = await serve();
    const first = await a.client.createThread({ name: "keyed" }, "key-pg-threads-1");
    const replay = await b.client.createThread({ name: "keyed" }, "key-pg-threads-1");
    expect(replay.id).toBe(first.id);
    const response = await fetch(`${a.handle.url}/studio/v1/threads/${encodeURIComponent(first.id)}`, {
      method: "DELETE", headers: { authorization: `Bearer ${a.token}`, "idempotency-key": "key-pg-threads-delete" }
    });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain(url!);
    // The thread is gone on both servers.
    for (const server of [a, b]) await expect(server.client.getThread(first.id)).rejects.toMatchObject({ status: 404 });
  });

  it("run deletion authorization on a URL treats a run known only to the local studio_run_deletions table as missing", async () => {
    await plantThread("pg-thread");
    const seen: ServeAuthRequest[] = [];
    const a = await serve({ auth: { "*": (request: ServeAuthRequest) => { seen.push(request); return { allow: true }; } } });
    // A stale SQLite deletion row (the table is not written on a URL) naming a run Postgres does not know.
    const sqlite = new DatabaseSync(a.storePath);
    try {
      sqlite.exec("CREATE TABLE IF NOT EXISTS studio_run_deletions (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, expires_at TEXT NOT NULL)");
      sqlite.prepare("INSERT INTO studio_run_deletions (run_id, thread_id, expires_at) VALUES (?, ?, ?)")
        .run("run-sqlite-only", "pg-thread", new Date(Date.now() + 86_400_000).toISOString());
    } finally { sqlite.close(); }
    await fetch(`${a.handle.url}/studio/v1/runs/run-sqlite-only`, {
      method: "DELETE", headers: { authorization: `Bearer ${a.token}`, "idempotency-key": "key-pg-run-delete" }
    });
    const decided = seen.find((request) => request.operationId === "deleteRun");
    expect(decided, "the deleteRun request must reach the policy").toBeDefined();
    expect(decided!.resourceContext).toEqual({ kind: "run", state: "missing", runId: "run-sqlite-only" });
  });
});
