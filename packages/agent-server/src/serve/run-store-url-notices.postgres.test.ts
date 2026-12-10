// Run-end and wait notices with `--run-store-url`. Nothing builds a run notice on the Postgres store yet,
// so a server that sends run events skips queueing them and says so once per process, in one value-free line, instead
// of queueing nothing in silence or writing a notice row to the local SQLite file. The Postgres cases run only when
// OMEGA_TEST_POSTGRES_URL names a database; without it they are reported skipped. The URL is not printed.
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStudioRunStoreUrl, StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const SENTENCE = "run notices are not yet supported with --run-store-url";
const handles: AgentServerHandle[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-notices-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as unknown as { dropPostgresStudioRunStoreSchema(url: string, schema: string): Promise<void> };
  await testing.dropPostgresStudioRunStoreSchema(url!, SCHEMA);
}

/** A run events receiver that accepts every notice. */
async function receiver(): Promise<string> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ event_id: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", duplicate: false, webhook: "none" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The env of a server that sends run events (as run-store-url-step5.postgres.test.ts configures it). */
async function runEventsEnv(): Promise<NodeJS.ProcessEnv> {
  const stub = await receiver();
  const secretFile = path.join(dir, `${Math.random().toString(36).slice(2)}.secret`);
  await writeFile(secretFile, "synthetic-secret");
  return { ...process.env, OMEGA_RUN_EVENTS_URL: `${stub}/run-events`, OMEGA_RUN_EVENTS_KEY_ID: "synthetic-key", OMEGA_RUN_EVENTS_SECRET_FILE: secretFile, OMEGA_DEPLOY_REVISION: "1", OMEGA_DEPLOY_ENV: "production" };
}

async function serve(options: Partial<AgentServerOptions> = {}) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, ...options } as AgentServerOptions);
  handles.push(handle);
  return { handle, storePath, client: new StudioClient({ baseUrl: handle.url, token }) };
}

/** Everything written to stderr and stdout while `body` runs. */
async function capture(body: () => Promise<void>): Promise<string> {
  const written: string[] = [];
  const stderr = process.stderr.write.bind(process.stderr), stdout = process.stdout.write.bind(process.stdout);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return stderr(chunk as never, ...(rest as never[])); }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return stdout(chunk as never, ...(rest as never[])); }) as typeof process.stdout.write;
  try { await body(); } finally {
    process.stderr.write = stderr;
    process.stdout.write = stdout;
  }
  return written.join("");
}

/** The notice rows of `runId` in the local SQLite file. */
async function sqliteNotices(storePath: string, runId: string): Promise<number> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(storePath, { readOnly: true });
  try { return (db.prepare("SELECT notice_id FROM studio_run_notices WHERE run_id = ?").all(runId) as unknown[]).length; } finally { db.close(); }
}

/** The notice rows of `runId` in the Postgres run store. */
async function postgresNotices(runId: string): Promise<number> {
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => { query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> } };
  const pool = new Pool({ connectionString: url! });
  try { return (await pool.query(`SELECT notice_id FROM ${SCHEMA}.studio_run_notices WHERE run_id = $1`, [runId])).rows.length; } finally { await pool.end(); }
}

/** A dev store on the Postgres run store, opened as `omega serve` opens it when it sends run events. */
async function openDevStore(): Promise<StudioDevStore> {
  const external = await openStudioRunStoreUrl(url!, { environment: "production", runEvents: { environment: "production", revision: 1 } });
  const devStore = await StudioDevStore.open({
    location: path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`), runs: external.runs,
    runEvents: { environment: "production", revision: 1 },
    runStore: {
      index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
      writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, close: () => external.close()
    }
  });
  cleanups.push(() => devStore.close());
  return devStore;
}

const count = (text: string): number => text.split(SENTENCE).length - 1;

describe.skipIf(url === undefined || url === "")("run notices on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a run that ends on a run store URL with run events queues its notice in Postgres, none in SQLite, and writes no refusal line", async () => {
    const env = await runEventsEnv();
    const runs: string[] = [];
    let storePath = "";
    const logged = await capture(async () => {
      const served = await serve({ runStoreUrl: url!, env });
      storePath = served.storePath;
      for (const name of ["Ada", "Grace"]) {
        const run = await served.client.run({ entry: "greet", input: name });
        expect(run.status).toBe("succeeded");
        runs.push(run.id);
      }
    });
    expect(count(logged)).toBe(0);
    expect(logged).not.toContain("--run-store-url");
    expect(logged).not.toContain(url!);
    for (const runId of runs) {
      expect(await sqliteNotices(storePath, runId)).toBe(0);
      expect(await postgresNotices(runId)).toBe(1);
    }
  });

  it("a run that ends through the run index on a run store URL queues one end notice in Postgres in the same write, and writes no refusal line", async () => {
    const devStore = await openDevStore();
    const owner = { pid: process.pid, server: "notices-test", attempt: "attempt_1" };
    const logged = await capture(async () => {
      await devStore.runStore.index.start({
        id: "run_notices", workflowId: "flow", traceId: "", executionId: "run_notices", createdAt: "2026-10-13T00:00:00.000Z", startedAt: "2026-10-13T00:00:00.100Z",
        workflow: { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: { input: "hi" }, steps: [], checkpoints: []
      }, owner);
      await devStore.runStore.index.settle("run_notices", owner, "succeeded", { steps: [], checkpoints: [], at: "2026-10-13T00:00:01.000Z" });
    });
    expect(count(logged)).toBe(0);
    const queued = await devStore.records.notices.forRun("run_notices");
    expect(queued.map((row) => [row.kind, row.attempt, row.state])).toEqual([["end", 1, "pending"]]);
    expect(JSON.parse(queued[0]!.body)).toMatchObject({ event: "run.completed" });
    expect(queued[0]!.body).toContain("run_notices");
    expect(devStore.notices.forRun("run_notices")).toEqual([]);
  });
});

describe("run notices without a run store URL", () => {
  it("(control) with no URL, a run that ends with run events queues its notice in SQLite and logs no refusal", async () => {
    const env = await runEventsEnv();
    let storePath = "", runId = "";
    const logged = await capture(async () => {
      const served = await serve({ env });
      storePath = served.storePath;
      const run = await served.client.run({ entry: "greet", input: "Ada" });
      expect(run.status).toBe("succeeded");
      runId = run.id;
    });
    expect(count(logged)).toBe(0);
    expect(await sqliteNotices(storePath, runId)).toBe(1);
  });
});
