// `omega serve --run-store-url postgres://…` (hybrid): the run path (run index, events, threads,
// idempotency keys, notices) is on Postgres; datasets, experiments, evaluators, lineage, run graph and policies stay on
// the local SQLite file and its sidecar folders. The Postgres cases run only when OMEGA_TEST_POSTGRES_URL names a
// database (CI's convention); without it they are reported skipped, never green. The URL is never printed.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-run-store-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

/** The Postgres run store helpers Studio exposes for tests (`@omega/studio/testing`); undefined in builds without the Postgres run store. */
async function postgresHelpers(): Promise<{
  open: (url: string) => Promise<{ index: { get(id: string): Promise<{ status: string; checkpoints: readonly unknown[] } | undefined>; list(): Promise<{ id: string }[]> }; events: { list(id: string): Promise<unknown[]> }; close(): Promise<void> }>;
  drop: (url: string, schema: string) => Promise<void>;
}> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  const open = testing.createPostgresStudioRunStore, drop = testing.dropPostgresStudioRunStoreSchema;
  if (typeof open !== "function" || typeof drop !== "function") throw new Error("@omega/studio/testing does not expose the Postgres run store");
  return { open: open as never, drop: drop as never };
}

async function serve(options: Partial<AgentServerOptions> & { readonly runStoreUrl?: string } = {}) {
  const token = options.token ?? mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, ...options } as AgentServerOptions);
  handles.push(handle);
  return { handle, storePath, client: new StudioClient({ baseUrl: handle.url, token }) };
}

/** The ids in the local SQLite file's own run index. */
async function sqliteRunIds(storePath: string): Promise<string[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(storePath, { readOnly: true });
  try { return (db.prepare("SELECT id FROM studio_runs").all() as { id: string }[]).map((row) => row.id); } finally { db.close(); }
}

describe.skipIf(url === undefined || url === "")("omega serve on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await (await postgresHelpers()).drop(url!, SCHEMA); });

  it("starts, runs a turn, and the run, its events and its checkpoint are in Postgres", async () => {
    const { client, storePath } = await serve({ runStoreUrl: url! });
    const run = await client.run({ entry: "greet", input: "Ada" });
    expect(run.status).toBe("succeeded");
    const store = await (await postgresHelpers()).open(url!);
    try {
      const indexed = await store.index.get(run.id);
      expect(indexed?.status).toBe("succeeded");
      expect(indexed!.checkpoints.length).toBeGreaterThan(0);
      expect((await store.events.list(run.id)).length).toBeGreaterThan(0);
    } finally { await store.close(); }
    expect(await sqliteRunIds(storePath)).not.toContain(run.id);
  });

  it("list, read and cancel of that run answer from Postgres", async () => {
    const a = await serve({ runStoreUrl: url! });
    const b = await serve({ runStoreUrl: url! });
    const run = await a.client.run({ entry: "greet", input: "Ada" });
    // B has its own SQLite file: it can only know A's run through Postgres.
    expect((await b.client.listRuns()).runs.map((item) => item.id)).toContain(run.id);
    expect((await b.client.getRun(run.id))).toMatchObject({ id: run.id, status: "succeeded", entryId: "greet" });
    const waiting = await a.client.run({ entry: "wait", input: {} }, { background: true });
    expect(waiting.status).toBe("running");
    const cancelled = await a.client.cancel(waiting.id);
    expect(cancelled.status).not.toBe("running");
    const store = await (await postgresHelpers()).open(url!);
    try {
      const deadline = Date.now() + 10_000;
      while ((await store.index.get(waiting.id))?.status === "running" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      const status = (await store.index.get(waiting.id))?.status;
      expect(["interrupted", "cancelled"]).toContain(status);
      expect((await b.client.getRun(waiting.id)).status).toBe(status);
    } finally { await store.close(); }
  });

  it("a delayed run on a URL starts and records in Postgres", async () => {
    const { client, storePath } = await serve({ runStoreUrl: url! });
    const queued = await client.run({ entry: "greet", input: "Ada", afterSeconds: 1 }, { background: true });
    expect(queued.status).toBe("queued");
    const store = await (await postgresHelpers()).open(url!);
    try {
      expect((await store.index.get(queued.id))?.status).toBe("queued");
      const deadline = Date.now() + 15_000;
      while ((await store.index.get(queued.id))?.status !== "succeeded" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      const indexed = await store.index.get(queued.id);
      expect(indexed?.status).toBe("succeeded");
      expect(indexed!.checkpoints.length).toBeGreaterThan(0);
      expect((await store.events.list(queued.id)).length).toBeGreaterThan(0);
    } finally { await store.close(); }
    expect((await client.getRun(queued.id)).status).toBe("succeeded");
    expect(await sqliteRunIds(storePath)).not.toContain(queued.id);
  });

  it("a deployment stop on a run store URL cancels the Postgres-stored running and queued runs", async () => {
    const token = mintServeToken();
    const { handle, client } = await serve({ runStoreUrl: url!, token, env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOYMENT_STOPPED: "" } });
    const running = await client.run({ entry: "wait", input: {} }, { background: true });
    expect(running.status).toBe("running");
    const queued = await client.run({ entry: "greet", input: "Ada", afterSeconds: 3600 }, { background: true });
    expect(queued.status).toBe("queued");
    const stopped = await fetch(`${handle.url}/deployment/stop`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ reason: "maintenance", cancelInFlight: true })
    });
    expect(stopped.status).toBe(200);
    const store = await (await postgresHelpers()).open(url!);
    try {
      const deadline = Date.now() + 15_000;
      const settled = async () => {
        const [a, b] = await Promise.all([store.index.get(running.id), store.index.get(queued.id)]);
        return a?.status !== "running" && a?.status !== "queued" && b?.status === "cancelled";
      };
      while (!(await settled()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(["interrupted", "cancelled"]).toContain((await store.index.get(running.id))?.status);
      expect((await store.index.get(queued.id))?.status).toBe("cancelled");
    } finally { await store.close(); }
  });

  it("a repeated idempotency key on a URL returns the first run", async () => {
    const a = await serve({ runStoreUrl: url! });
    const b = await serve({ runStoreUrl: url! });
    const first = await a.client.run({ entry: "greet", input: "Ada" }, { idempotencyKey: "step2-repeat" });
    // The same replica, then another one with its own SQLite file: only Postgres knows the key.
    expect((await a.client.run({ entry: "greet", input: "Ada" }, { idempotencyKey: "step2-repeat" })).id).toBe(first.id);
    expect((await b.client.run({ entry: "greet", input: "Ada" }, { idempotencyKey: "step2-repeat" })).id).toBe(first.id);
    expect((await a.client.listRuns()).runs.filter((item) => item.id === first.id || item.entryId === "greet")).toHaveLength(1);
    const error = await a.client.run({ entry: "greet", input: "Grace" }, { idempotencyKey: "step2-repeat" }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ status: 422, code: "idempotency_conflict" });
  });

  it("an abandoned key can be reused", async () => {
    const a = await serve({ runStoreUrl: url! });
    const b = await serve({ runStoreUrl: url! });
    // A reserved metadata key is refused after the key began and before any run exists: the key is released.
    const refused = await a.client.run({ entry: "greet", input: "Ada", metadata: { studioPreset: "x" } } as never, { idempotencyKey: "step2-abandon" })
      .then(() => undefined, (caught: unknown) => caught);
    expect(refused).toMatchObject({ status: 400, code: "invalid_run" });
    const store = await (await postgresHelpers()).open(url!) as unknown as { idempotency: { begin(key: string, fingerprint: string): Promise<{ kind: string }>; abandon(key: string): Promise<void> }; close(): Promise<void> };
    try {
      // Postgres holds no pending row for the key.
      expect((await store.idempotency.begin("step2-abandon", "probe")).kind).toBe("new");
      await store.idempotency.abandon("step2-abandon");
    } finally { await store.close(); }
    const reused = await a.client.run({ entry: "greet", input: "Grace" }, { idempotencyKey: "step2-abandon" });
    expect(reused.status).toBe("succeeded");
    // The reused key now answers with that run on every replica.
    expect((await b.client.run({ entry: "greet", input: "Grace" }, { idempotencyKey: "step2-abandon" })).id).toBe(reused.id);
  });

  it("thread delete and thread prune on a URL act on the run store: an unknown thread is not found, never refused or acted on in SQLite", async () => {
    const token = mintServeToken();
    const { handle } = await serve({ runStoreUrl: url!, token });
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${handle.url}${route}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, text: await response.text() };
    };
    for (const [method, route, body] of [["DELETE", "/studio/v1/threads/t-1"], ["POST", "/studio/v1/threads/prune", { threadIds: ["t-1"] }]] as const) {
      const answer = await call(method, route, body);
      // Both work with a URL (each commits in one Postgres transaction): a thread the run store does not hold is not found.
      if (method === "DELETE") expect(answer.status, `${method} ${route}`).toBe(404);
      else {
        expect(answer.status, `${method} ${route}`).toBe(200);
        expect(JSON.parse(answer.text)).toMatchObject({ deleted: [], skipped: [{ threadId: "t-1", code: "thread_not_found" }] });
      }
      expect(answer.text).not.toContain("is not yet supported with --run-store-url");
      expect(answer.text).not.toContain("postgres://");
    }
  });

  it("with a URL, a dataset created through serve is still in the local files beside the SQLite store", async () => {
    const { client, storePath } = await serve({ runStoreUrl: url! });
    await client.addDatasetRow("hybrid-pin", { input: "Ada", output: "Hello, Ada" } as never);
    expect((await client.datasets()).datasets.map((item) => item.name)).toContain("hybrid-pin");
    // Datasets live in the store's sidecars, one folder per scope key (datasets/scopes/<key hash>/<name>.jsonl): never in Postgres.
    const datasets = path.join(`${storePath}.sidecars`, "datasets");
    expect(existsSync(datasets)).toBe(true);
    const files = readdirSync(datasets, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "hybrid-pin.jsonl");
    expect(files).toHaveLength(1);
  });
});

describe("omega serve's run store URL", () => {
  it("a bad or unreachable URL fails at start with a value-free error (no password in the message or logs)", async () => {
    const password = "Sup3rS3cretPassw0rd";
    const written: string[] = [];
    const stderr = process.stderr.write.bind(process.stderr), stdout = process.stdout.write.bind(process.stdout);
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return stderr(chunk as never, ...(rest as never[])); }) as typeof process.stderr.write;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return stdout(chunk as never, ...(rest as never[])); }) as typeof process.stdout.write;
    try {
      for (const bad of [`postgres://omega:${password}@127.0.0.1:1/omega`, `postgres://omega:${password}@[not a host/omega`, `mysql://omega:${password}@127.0.0.1/omega`]) {
        const started = serve({ runStoreUrl: bad });
        const error = await started.then(() => undefined, (caught: unknown) => caught);
        expect(error, "start must fail").toBeInstanceOf(Error);
        expect(`${(error as Error).message}\n${(error as Error).stack ?? ""}\n${JSON.stringify(error)}`).not.toContain(password);
        expect((error as Error).message).toMatch(/run store/i);
      }
    } finally {
      process.stderr.write = stderr;
      process.stdout.write = stdout;
    }
    expect(written.join("")).not.toContain(password);
  });

  it("(control) with no URL, serve stays on SQLite exactly as today", async () => {
    const { client, storePath } = await serve();
    const run = await client.run({ entry: "greet", input: "Ada" });
    expect(run.status).toBe("succeeded");
    expect(await sqliteRunIds(storePath)).toContain(run.id);
  });
});
