// Front callbacks and resource authorization on the Postgres run store: a thread, a run link
// or an interrupt that exists only in Postgres is known to the front and to thread-resources. Postgres cases run only
// when OMEGA_TEST_POSTGRES_URL names a database; without it they are reported skipped. The URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStudioRunStoreUrl, StudioDevStore } from "@omega/studio";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import type { ServeAuthRequest } from "./auth/actions.js";
import { a2aTaskInScopeOf, interruptThreadOf, runThreadOf } from "./auth/thread-resources.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;
const NOW = "2026-01-01T00:00:00.000Z";

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-thread-resources-pg-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

/** A second connection to the same Postgres schema, to plant rows the serve process did not write. */
async function seedStore() {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  return await (testing.createPostgresStudioRunStore as (url: string) => Promise<{
    threads: { create(row: unknown): Promise<unknown>; link(link: unknown): Promise<void> }; close(): Promise<void>;
  }>)(url!);
}

describe.skipIf(url === undefined || url === "")("front callbacks and thread resources on Postgres (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  const plant = async (threadId: string, runId?: string) => {
    const seed = await seedStore();
    try {
      await seed.threads.create({ id: threadId, entryId: "greet", name: "pg only", metadata: { owner: "alice", "omega:stamped": ["owner"] }, createdAt: NOW, updatedAt: NOW });
      if (runId !== undefined) await seed.threads.link({ runId, threadId, entryId: "greet", createdAt: NOW });
    } finally { await seed.close(); }
  };

  async function serveWithPolicy(name: string) {
    const seen: ServeAuthRequest[] = [];
    const token = mintServeToken();
    const handle = await startAgentServer({
      projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, `${name}.sqlite`), runStoreUrl: url!,
      auth: { "*": (request: ServeAuthRequest) => { seen.push(request); return { allow: true }; } }
    } as AgentServerOptions);
    handles.push(handle);
    const post = (pathname: string, body: unknown) => fetch(`${handle.url}${pathname}`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { seen, post };
  }

  it("the front admits a thread that exists only in Postgres", async () => {
    await plant("pg-only");
    const { seen, post } = await serveWithPolicy("front");
    // A caller-id create of a thread that exists: the front reads it under the read policy (existence is known).
    await post("/studio/v1/threads", { threadId: "pg-only", ifExists: "do_nothing" });
    const read = seen.find((request) => request.operationId === "getThread");
    expect(read, "the front must treat the Postgres-only thread as existing and authorize its read").toBeDefined();
    expect(read).toMatchObject({ resourceContext: { kind: "thread", state: "found", threadId: "pg-only", metadata: { owner: "alice" } } });
  });

  it("a run on a thread that exists only in Postgres is authorized as a run on an existing thread, not a create", async () => {
    await plant("pg-only");
    const { seen, post } = await serveWithPolicy("run");
    await post("/studio/v1/threads/pg-only/runs", { entry: "greet", input: "Ada", ifNotExists: "create" });
    expect(seen.map((request) => request.operationId)).not.toContain("createThread");
    expect(seen.find((request) => request.operationId === "createThreadRun")).toMatchObject({ resourceContext: { kind: "thread", state: "found", threadId: "pg-only" } });
  });

  it("interruptThreadOf and a2aTaskInScope resolve a run linked to a thread only in Postgres", async () => {
    await plant("pg-only", "run-pg-1");
    const external = await openStudioRunStoreUrl(url!, {});
    const devStore = await StudioDevStore.open({ location: path.join(dir, "scope.sqlite"), runs: external.runs,
      runStore: { index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
        writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, close: () => external.close() } });
    try {
      // The interrupt table stays on SQLite (Studio creates it when it starts; this store never started Studio).
      devStore.sqlite.exec("CREATE TABLE IF NOT EXISTS studio_interrupts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL)");
      devStore.sqlite.prepare("INSERT INTO studio_interrupts (id, run_id) VALUES (?, ?)").run("stored-int", "run-pg-1");
      expect(await interruptThreadOf(devStore, "stored-int")).toBe("pg-only");
      expect(await interruptThreadOf(devStore, "run-pg-1:approval:k")).toBe("pg-only");
      expect(await interruptThreadOf(devStore, "no-such-run:approval:k")).toBeUndefined();
      expect(await a2aTaskInScopeOf(devStore, "run-pg-1", { owner: "alice" })).toBe(true);
      expect(await a2aTaskInScopeOf(devStore, "run-pg-1", { owner: "bob" })).toBe(false);
    } finally { devStore.close(); }
  });

  it("runThreadOf resolves the thread of a run linked only in Postgres, so a run command's state update is judged on that thread", async () => {
    await plant("pg-only", "run-pg-2");
    const external = await openStudioRunStoreUrl(url!, {});
    const devStore = await StudioDevStore.open({ location: path.join(dir, "run-thread.sqlite"), runs: external.runs,
      runStore: { index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
        writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, close: () => external.close() } });
    try {
      expect(await runThreadOf(devStore, "run-pg-2")).toBe("pg-only");
      expect(await runThreadOf(devStore, "no-such-run")).toBeUndefined();
      expect(await runThreadOf(devStore, "")).toBeUndefined();
    } finally { devStore.close(); }
  });
});
