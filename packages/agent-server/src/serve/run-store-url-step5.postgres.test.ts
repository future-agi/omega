// With `--run-store-url`, the run events sender (notices), the thread TTL sweep and the cron routes
// reach Postgres through the async records seam, or refuse in one value-free sentence. The Postgres cases run only when
// OMEGA_TEST_POSTGRES_URL names a database; without it they are reported skipped, never green.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStudioRunStoreUrl, StudioDevStore, type StudioRunStoreUrlStores } from "@omega/studio";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { serveThreadTtl } from "./thread-ttl.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const handles: AgentServerHandle[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-step5-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as unknown as { dropPostgresStudioRunStoreSchema(url: string, schema: string): Promise<void> };
  await testing.dropPostgresStudioRunStoreSchema(url!, "omega_studio");
}

async function receiver(answer: (req: IncomingMessage) => number): Promise<{ url: string; seen: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body: string }> }> {
  const seen: Array<{ method: string; url: string; headers: IncomingMessage["headers"]; body: string }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(answer(req), { "content-type": "application/json" });
      res.end(JSON.stringify({ event_id: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", duplicate: false, webhook: "none" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function until(done: () => boolean | Promise<boolean>, label: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function openDevStore(environment?: string): Promise<{ devStore: StudioDevStore; external: StudioRunStoreUrlStores }> {
  const external = await openStudioRunStoreUrl(url!, environment === undefined ? {} : { environment });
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
  return { handle, token, storePath };
}

describe.skipIf(url === undefined || url === "")("omega serve step 5 on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("run events sender: a notice queued in Postgres is delivered and settled there", async () => {
    const stub = await receiver(() => 202);
    // The run row and its owner exist in Postgres only; the notice is queued through the records seam.
    const secretFile = path.join(dir, `${Math.random().toString(36).slice(2)}.secret`);
    await writeFile(secretFile, "synthetic-secret");
    const { handle } = await serve({
      runStoreUrl: url!,
      env: { ...process.env, OMEGA_RUN_EVENTS_URL: `${stub.url}/run-events`, OMEGA_RUN_EVENTS_KEY_ID: "synthetic-key", OMEGA_RUN_EVENTS_SECRET_FILE: secretFile, OMEGA_DEPLOY_REVISION: "1", OMEGA_DEPLOY_ENV: "production" }
    });
    expect(handle.url).toMatch(/^http/);
    const { external } = await openDevStore("production");
    const owner = { pid: process.pid, server: "step5-test", attempt: "attempt_1" };
    await external.store.index.start({
      id: "run_step5", workflowId: "flow", traceId: "", executionId: "run_step5", createdAt: "2026-10-13T00:00:00.000Z", startedAt: "2026-10-13T00:00:00.100Z",
      workflow: { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: { input: "hi" }, steps: [], checkpoints: []
    }, owner);
    const body = JSON.stringify({ protocol: "omega-deploy-run-event/v1", run: { id: "run_step5" } });
    const noticeId = await external.store.notices.enqueue("run_step5", owner, { noticeId: "ntc_step5", attempt: 1, kind: "end", environment: "production", body, at: new Date().toISOString() });
    expect(noticeId).toBe("ntc_step5");
    await until(async () => (await external.store.notices.get("ntc_step5"))?.state === "sent", "the notice to be sent from Postgres");
    expect(stub.seen.length).toBeGreaterThan(0);
    expect(stub.seen[0]!.headers["idempotency-key"]).toBe("ntc_step5");
    expect(stub.seen[0]!.body).toBe(body);
  });

  it("thread TTL: an expired thread stored in Postgres is swept", async () => {
    const stub = await receiver(() => 200);
    const { devStore } = await openDevStore();
    const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    await devStore.records.threads.create({ id: "thread_step5", entryId: null, name: "old", metadata: {}, ttl: { strategy: "delete", ttlMinutes: 1 }, createdAt: old, updatedAt: old });
    const sweeper = serveThreadTtl({ devStore, config: undefined, upstream: { port: Number(new URL(stub.url).port), token: "synthetic" }, timing: { tickMs: 20 } });
    cleanups.push(() => sweeper.stop());
    await until(() => stub.seen.some((request) => request.method === "DELETE" && request.url === "/studio/v1/threads/thread_step5"), "the sweep to delete the Postgres thread");
  });

  it("crons: a cron route on a run store URL answers and keeps the cron in Postgres, nothing in the local file", async () => {
    const { handle, token, storePath } = await serve({ runStoreUrl: url! });
    const response = await fetch(`${handle.url}/studio/v1/crons`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ schedule: "* * * * *", entry: "greet", input: { name: "Ada" } })
    });
    const created = await response.json() as { id: string };
    expect(response.status).toBe(201);
    expect(JSON.stringify(created)).not.toContain(url!);
    const listed = await fetch(`${handle.url}/studio/v1/crons`, { headers: { authorization: `Bearer ${token}` } });
    expect(listed.status).toBe(200);
    expect((await listed.json() as { crons: Array<{ id: string }> }).crons.map((cron) => cron.id)).toEqual([created.id]);
    const { DatabaseSync } = await import("node:sqlite");
    const local = new DatabaseSync(storePath);
    try { expect(local.prepare("SELECT count(*) AS n FROM studio_crons").get()).toEqual({ n: 0 }); } finally { local.close(); }
  });
});
