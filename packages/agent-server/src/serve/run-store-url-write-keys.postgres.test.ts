// `omega serve --run-store-url`: the Idempotency-Key of a write that does not keep its own (a thread rename here) is kept
// in Postgres with the run store, so a retry that reaches another server on the same URL gets the first answer. Without a
// URL the key stays in the local store. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { createRequire } from "node:module";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const projects: string[] = [];
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-write-keys-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); await Promise.all(projects.splice(0).map((project) => rm(project, { recursive: true, force: true }))); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

async function serve(options: { readonly runStoreUrl?: string } = {}) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, ...options } as AgentServerOptions);
  handles.push(handle);
  return { handle, token, storePath, client: new StudioClient({ baseUrl: handle.url, token }) };
}
type Served = Awaited<ReturnType<typeof serve>>;

// Two authenticated users, from synthetic local credentials (a fixture, not a production authentication example).
const PRINCIPALS = `
  export const auth = {
    authenticate: ({ headers }) => {
      const credential = headers['x-fixture-credential'];
      return credential === 'user-a' || credential === 'user-b' ? { kind: 'user', id: credential } : null;
    },
    auth: { '*': () => ({ allow: true }) }
  };
`;

/** A server on `runStoreUrl` whose project authenticates the two fixture users; `rename` sends as one of them. */
async function servePrincipals(runStoreUrl: string) {
  // Inside the package's ignored .omega folder, as idempotency-principal-scope.test.ts does, so the project's modules resolve.
  await mkdir(SCRATCH, { recursive: true });
  const project = await mkdtemp(path.join(SCRATCH, "write-keys-principals-"));
  projects.push(project);
  await cp(FIXTURE, project, { recursive: true });
  await writeFile(path.join(project, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(project, "auth.mjs"), PRINCIPALS);
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: project, port: 0, token, storePath, runStoreUrl } as AgentServerOptions);
  handles.push(handle);
  const call = (credential: string, method: string, route: string, body?: unknown, key?: string) => fetch(`${handle.url}${route}`, {
    method, headers: { authorization: `Bearer ${token}`, "x-fixture-credential": credential,
      ...(key === undefined ? {} : { "idempotency-key": key }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { handle, call };
}

/** A thread rename with an Idempotency-Key: a write that takes the generic key. */
async function rename(server: Served, threadId: string, name: string, key: string) {
  const response = await fetch(`${server.handle.url}/studio/v1/threads/${encodeURIComponent(threadId)}`, {
    method: "PATCH", headers: { authorization: `Bearer ${server.token}`, "idempotency-key": key, "content-type": "application/json" }, body: JSON.stringify({ name })
  });
  return { status: response.status, replayed: response.headers.get("idempotent-replayed"), receipt: response.headers.get("studio-receipt-id"), text: await response.text() };
}

async function postgresKeys(key: string): Promise<Array<Record<string, unknown>>> {
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => { query(text: string, values: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>; end(): Promise<void> } };
  const pool = new Pool({ connectionString: url! });
  try { return (await pool.query(`SELECT * FROM ${SCHEMA}.studio_write_keys WHERE key = $1`, [key])).rows; } finally { await pool.end(); }
}

async function plantPostgresKey(key: string, fingerprint: string, expiresAt: string): Promise<void> {
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => { query(text: string, values: unknown[]): Promise<unknown>; end(): Promise<void> } };
  const pool = new Pool({ connectionString: url! });
  try {
    await pool.query(`INSERT INTO ${SCHEMA}.studio_write_keys (key, fingerprint, status, body_json, receipt_id, created_at, expires_at) VALUES ($1, $2, 200, '{}', NULL, $3, $3)`,
      [key, fingerprint, expiresAt]);
  } finally { await pool.end(); }
}

function sqliteKeys(storePath: string, key: string): number {
  const db = new DatabaseSync(storePath, { readOnly: true });
  try { return (db.prepare("SELECT key FROM studio_write_keys WHERE key = ?").all(key) as unknown[]).length; } finally { db.close(); }
}

describe.skipIf(url === undefined || url === "")("write keys on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("AN-IDEMPOTENCY-KEY-ANSWER-WRITTEN-ON-ONE-SERVER-IS-REPLAYED-BY-ANOTHER-ON-THE-SAME-URL", async () => {
    const a = await serve({ runStoreUrl: url! }), b = await serve({ runStoreUrl: url! });
    const thread = await a.client.createThread({ name: "before" });
    const first = await rename(a, thread.id, "after", "key-wk-replay");
    expect(first.status).toBe(200);
    expect(first.replayed).toBeNull();
    expect(first.receipt).not.toBeNull();
    // Another thread name written in between: a repeated write would put "after" back.
    await a.client.updateThread(thread.id, { name: "between" });
    const second = await rename(b, thread.id, "after", "key-wk-replay");
    expect(second.status).toBe(200);
    expect(second.replayed).toBe("true");
    expect(second.receipt).toBe(first.receipt);
    expect(second.text).toBe(first.text);
    expect((await b.client.getThread(thread.id)).name).toBe("between");
    // The key and its answer are in Postgres, and none is in either server's local file.
    const rows = await postgresKeys("key-wk-replay");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 200, receipt_id: first.receipt });
    expect(sqliteKeys(a.storePath, "key-wk-replay")).toBe(0);
    expect(sqliteKeys(b.storePath, "key-wk-replay")).toBe(0);
  });

  it("THE-SAME-KEY-WITH-ANOTHER-BODY-IS-REFUSED-AS-ON-SQLITE", async () => {
    const a = await serve({ runStoreUrl: url! }), b = await serve({ runStoreUrl: url! });
    const thread = await a.client.createThread({ name: "before" });
    expect((await rename(a, thread.id, "one", "key-wk-conflict")).status).toBe(200);
    const refused = await rename(b, thread.id, "two", "key-wk-conflict");
    // The SQLite store answers 422 idempotency_conflict for a key used with a different request.
    expect(refused.status).toBe(422);
    expect(refused.text).toContain("idempotency_conflict");
    expect((await b.client.getThread(thread.id)).name).toBe("one");
  });

  it("AN-EXPIRED-KEY-IS-FREE-AGAIN", async () => {
    const a = await serve({ runStoreUrl: url! });
    const thread = await a.client.createThread({ name: "before" });
    await rename(a, thread.id, "warmup", "key-wk-warmup"); // Creates the schema's rows.
    await plantPostgresKey("key-wk-expired", "another-request", "2020-01-01T00:00:00.000Z");
    const reused = await rename(a, thread.id, "fresh", "key-wk-expired");
    expect(reused.status).toBe(200);
    expect(reused.replayed).toBeNull();
    const rows = await postgresKeys("key-wk-expired");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 200 });
    expect(String(rows[0]!.expires_at) > new Date().toISOString()).toBe(true);
  });

  it("A-KEYED-WRITE-THAT-FAILS-LEAVES-NO-KEY-BEHIND (guard)", async () => {
    const a = await serve({ runStoreUrl: url! });
    const missing = await rename(a, "no-such-thread", "x", "key-wk-failed");
    expect(missing.status).toBe(404);
    expect(await postgresKeys("key-wk-failed")).toHaveLength(0);
    expect(sqliteKeys(a.storePath, "key-wk-failed")).toBe(0);
    const thread = await a.client.createThread({ name: "before" });
    // The same key is not left in flight: it can be used for a write that succeeds.
    expect((await rename(a, thread.id, "later", "key-wk-failed")).status).toBe(200);
  });

  it("WITHOUT-A-URL-THE-LOCAL-STORE-IS-UNCHANGED (guard)", async () => {
    const a = await serve();
    const thread = await a.client.createThread({ name: "before" });
    const first = await rename(a, thread.id, "after", "key-wk-local");
    const replay = await rename(a, thread.id, "after", "key-wk-local");
    expect(first.status).toBe(200);
    expect(replay).toMatchObject({ status: 200, replayed: "true", receipt: first.receipt, text: first.text });
    expect((await rename(a, thread.id, "other", "key-wk-local")).status).toBe(422);
    expect(sqliteKeys(a.storePath, "key-wk-local")).toBe(1);
  });

  it("A-KEYED-RUN-DELETE-ON-A-URL-IS-REPLAYED-NOT-LEFT-IN-FLIGHT", async () => {
    // Run delete on a URL writes its receipt, its key answer and its deletion outbox in one local write: its key stays local.
    const a = await serve({ runStoreUrl: url! });
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    expect(finished.status).toBe("succeeded");
    const del = async () => {
      const response = await fetch(`${a.handle.url}/studio/v1/runs/${encodeURIComponent(finished.id)}`, {
        method: "DELETE", headers: { authorization: `Bearer ${a.token}`, "idempotency-key": "key-wk-run-delete" }
      });
      return { status: response.status, replayed: response.headers.get("idempotent-replayed"), text: await response.text() };
    };
    const first = await del();
    expect(first.status).toBe(200);
    const retry = await del();
    expect(retry).toMatchObject({ status: 200, replayed: "true", text: first.text });
    expect(await postgresKeys("key-wk-run-delete")).toHaveLength(0);
    expect(sqliteKeys(a.storePath, "key-wk-run-delete")).toBe(1);
  });

  it("ANOTHER-USER-WITH-THE-SAME-KEY-AND-REQUEST-GETS-ITS-OWN-ANSWER-ON-A-URL (guard)", async () => {
    // The front stores an authenticated user's key under that user and its request's scope (front-server.ts principalIdempotencyKey).
    const a = await servePrincipals(url!);
    const created = await a.call("user-a", "POST", "/studio/v1/threads", { name: "before" });
    expect(created.status).toBe(201);
    const thread = await created.json() as { id: string };
    const route = `/studio/v1/threads/${encodeURIComponent(thread.id)}`;
    const first = await a.call("user-a", "PATCH", route, { name: "after" }, "key-wk-shared");
    expect(first.status).toBe(200);
    const firstReceipt = first.headers.get("studio-receipt-id");
    const other = await a.call("user-b", "PATCH", route, { name: "after" }, "key-wk-shared");
    expect(other.status).toBe(200);
    expect(other.headers.get("idempotent-replayed")).toBeNull();
    expect(other.headers.get("studio-receipt-id")).not.toBe(firstReceipt);
    const again = await a.call("user-a", "PATCH", route, { name: "after" }, "key-wk-shared");
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.headers.get("studio-receipt-id")).toBe(firstReceipt);
    // Stored under the scoped keys, never the raw header.
    expect(await postgresKeys("key-wk-shared")).toHaveLength(0);
  });

  it("A-FAILURE-BETWEEN-THE-WRITE-AND-ITS-KEY-COMPLETION-LEAVES-NEITHER-AND-THE-RETRY-RUNS-ONCE", async () => {
    const a = await serve({ runStoreUrl: url! });
    const thread = await a.client.createThread({ name: "before" });
    const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => { query(text: string): Promise<unknown>; end(): Promise<void> } };
    const db = new Pool({ connectionString: url! });
    try {
      // The failure is injected after the rename is written and before its key is completed: completing the key raises.
      await db.query(`CREATE FUNCTION ${SCHEMA}.refuse_key_complete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.status IS NOT NULL THEN RAISE EXCEPTION 'injected key completion failure'; END IF; RETURN NEW; END $$`);
      await db.query(`CREATE TRIGGER refuse_key_complete BEFORE UPDATE ON ${SCHEMA}.studio_write_keys FOR EACH ROW EXECUTE FUNCTION ${SCHEMA}.refuse_key_complete()`);
      const failed = await rename(a, thread.id, "after", "key-wk-atomic");
      expect(failed.status).toBeGreaterThanOrEqual(500);
      // Neither the write nor the key: the thread keeps its name and no key is in flight.
      expect((await a.client.getThread(thread.id)).name).toBe("before");
      expect(await postgresKeys("key-wk-atomic")).toHaveLength(0);
      await db.query(`DROP TRIGGER refuse_key_complete ON ${SCHEMA}.studio_write_keys`);
    } finally { await db.end(); }
    const retry = await rename(a, thread.id, "after", "key-wk-atomic");
    expect(retry).toMatchObject({ status: 200, replayed: null });
    expect((await a.client.getThread(thread.id)).name).toBe("after");
    const replay = await rename(a, thread.id, "after", "key-wk-atomic");
    expect(replay).toMatchObject({ status: 200, replayed: "true", receipt: retry.receipt });
  });

  it("A-KEYED-WRITE-WHOSE-KEY-IS-HELD-PAST-THE-BOUND-IS-REFUSED-IN-FLIGHT-NOT-LEFT-WAITING", async () => {
    // Another connection holds the key's lock, as a first request with the same key does until it commits.
    const a = await serve({ runStoreUrl: url! });
    const thread = await a.client.createThread({ name: "before" });
    const { Client } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Client: new (config: object) => { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<unknown>; end(): Promise<void> } };
    const holder = new Client({ connectionString: url! });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["omega-studio-write-keys:key-wk-bounded"]);
      const started = Date.now();
      const response = await fetch(`${a.handle.url}/studio/v1/threads/${encodeURIComponent(thread.id)}`, {
        method: "PATCH", headers: { authorization: `Bearer ${a.token}`, "idempotency-key": "key-wk-bounded", "content-type": "application/json" },
        body: JSON.stringify({ name: "after" }), signal: AbortSignal.timeout(20_000)
      });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("idempotency_in_flight");
      expect(Date.now() - started).toBeLessThan(15_000);
      await holder.query("ROLLBACK");
    } finally { await holder.end().catch(() => undefined); }
    expect((await a.client.getThread(thread.id)).name).toBe("before");
    expect((await rename(a, thread.id, "after", "key-wk-bounded")).status).toBe(200);
  }, 60_000);

  it("A-KEYED-WRITE-THAT-ANSWERS-204-ON-A-URL-IS-ANSWERED-AND-REPLAYED", async () => {
    // Claiming from an empty annotation queue changes nothing and answers 204 with no body; a keyed retry replays it.
    const a = await servePrincipals(url!);
    const created = await a.call("user-a", "POST", "/studio/v1/annotation-queues", { name: "wk-claim" });
    expect(created.status).toBe(201);
    const { queue } = await created.json() as { queue: { id: string } };
    const route = `/studio/v1/annotation-queues/${encodeURIComponent(queue.id)}/next`;
    const first = await a.call("user-a", "POST", route, undefined, "key-wk-claim");
    expect(first.status).toBe(204);
    const retry = await a.call("user-a", "POST", route, undefined, "key-wk-claim");
    expect(retry.status).toBe(204);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
  });
});
