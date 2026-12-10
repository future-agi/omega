// A managed bootstrap revision on a Postgres run store: with a run store URL the revision serves, its runs, its runtime
// lease and its admission are in Postgres. The Postgres case runs only when OMEGA_TEST_POSTGRES_URL names a database
// (CI's convention); without it the case is reported skipped, never green. The URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import { startAgentServer } from "./agent-server.js";
import { mintRevisionControlCredential, mintServeToken, revisionControlDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const DEPLOYMENT = "managed-run-store-url-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
let dir: string;

type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
function pool(): Pool {
  const { Pool: PgPool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => Pool };
  return new PgPool({ connectionString: url, max: 2, options: `-c search_path=${SCHEMA}` });
}
async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  if (typeof testing.dropPostgresStudioRunStoreSchema !== "function") throw new Error("@omega/studio/testing does not expose the Postgres run store");
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}
// The serving port is chosen first: the managed wrapper does not expose its serving handle.
async function servingPort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(0, "127.0.0.1", () => resolve()); });
  const address = socket.address();
  if (address === null || typeof address === "string") throw new Error("No fixture address");
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-managed-run-store-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

describe.skipIf(url === undefined || url === "")("managed revision on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await dropSchema(); });

  it("a managed revision on a run store URL without its deployment's mask key refuses to boot, naming the variable and no value", async () => {
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    let refusal: unknown;
    try {
      const managed = prepareManagedRevisionServer({
        projectPath: FIXTURE, storePath: path.join(dir, "studio-keyless.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
        runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
        revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
      } as Parameters<typeof prepareManagedRevisionServer>[0]);
      cleanups.push(() => managed.close());
      await managed.ready();
    } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("OMEGA_RUN_STORE_MASK_KEY");
    expect((refusal as Error).message).not.toContain("postgres://");
    await expect(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow();
  });

  it("a managed revision keeps the strict rule: on the same local file (a shared /data) it refuses a run with no mask scope another server ran", async () => {
    const storePath = path.join(dir, "studio-shared-data.sqlite");
    const key = "7777777777777777777777777777777777777777777777777777777777777777";
    const plainToken = mintServeToken();
    const plain = await startAgentServer({ projectPath: FIXTURE, port: 0, token: plainToken, storePath, runStoreUrl: url!, env: { ...process.env, OMEGA_RUN_STORE_MASK_KEY: key } });
    let runId: string;
    try {
      runId = (await new StudioClient({ baseUrl: plain.url, token: plainToken }).run({ entry: "greet", input: { name: "Ada" } })).id;
    } finally { await plain.close(); }
    const db = pool();
    cleanups.push(() => db.end());
    // As an earlier release left it: no scope on the run; the local file holds its policy copy.
    await db.query("UPDATE studio_runs SET mask_scope = NULL WHERE id = $1", [runId]);
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath, token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: key, OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    expect((await managed.ready()).phase).toBe("active");
    const read = await fetch(`http://127.0.0.1:${port}/studio/v1/runs/${runId}`, { headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(10_000) });
    expect(read.status).toBe(409);
    expect(((await read.json()) as { error: { message: string } }).error.message)
      .toBe("This run was executed before this deployment's servers shared a mask set, so only the server that executed it can show it.");
  });

  it("a managed revision's run that names a tracing project is tagged in the same transaction as its link (the admitted-run write)", async () => {
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(dir, "studio-project-tag.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    expect((await managed.ready()).phase).toBe("active");
    const call = (route: string, body: unknown) => fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000)
    });
    const made = await call("/studio/v1/projects", { name: "support-a" });
    expect(made.status).toBe(201);
    const projectId = ((await made.json()) as { project: { id: string } }).project.id;
    const started = await call("/studio/v1/runs", { entry: "greet", input: { name: "Ada" }, project: projectId });
    const run = (await started.json()) as { id: string };
    expect(started.status, JSON.stringify(run)).toBe(200);
    const db = pool();
    cleanups.push(() => db.end());
    const tags = (await db.query("SELECT project_id FROM studio_run_projects WHERE run_id = $1", [run.id])).rows;
    expect(tags).toEqual([{ project_id: projectId }]);
    expect((await db.query("SELECT 1 FROM studio_run_links WHERE run_id = $1", [run.id])).rows).toHaveLength(1);
  });

  it("a managed bootstrap revision with a run store URL serves healthy, with its run, lease and admission in Postgres", async () => {
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(dir, "studio.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    // The refusal is gone: preparing and activating a bootstrap revision on a run store URL does not throw.
    const ready = await managed.ready();
    expect(ready.phase).toBe("active");
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) })).status).toBe(200);
    const state = await fetch(`http://127.0.0.1:${ready.controlPort}/revision/state`, {
      headers: { authorization: `Bearer ${controlCredential}` }, signal: AbortSignal.timeout(5_000)
    });
    expect(state.status).toBe(200);
    const runtime = (await state.json() as { runtime: { deploymentId: string; revision: number } }).runtime;
    expect(runtime).toMatchObject({ deploymentId: DEPLOYMENT, revision: 1 });

    const running = await new StudioClient({ baseUrl: base, token: bearer }).run({ entry: "wait", input: {} }, { background: true });
    expect(running.status).toBe("running");
    const db = pool();
    cleanups.push(() => db.end());
    const row = (await db.query("SELECT status, owner_runtime FROM studio_runs WHERE id = $1", [running.id])).rows[0];
    expect(row).toMatchObject({ status: "running", owner_runtime: JSON.stringify(runtime) });
    const lease = (await db.query("SELECT phase, expires_at FROM studio_runtime_leases WHERE identity = $1", [JSON.stringify(runtime)])).rows[0];
    expect(lease).toMatchObject({ phase: "active" });
    expect(Number(lease!.expires_at)).toBeGreaterThan(Date.now());
    const admission = (await db.query("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [DEPLOYMENT])).rows[0];
    expect(admission).toEqual({ generation: 1, identity: JSON.stringify(runtime) });
  }, 120_000);

  it("a managed Postgres revision finishes a sync run, a background run and a thread run, each saved as succeeded", async () => {
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(dir, "studio-finish.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    expect((await managed.ready()).phase).toBe("active");
    const client = new StudioClient({ baseUrl: `http://127.0.0.1:${port}`, token: bearer });
    const sync = await client.run({ entry: "greet", input: { name: "Ada" } });
    expect(sync.status).toBe("succeeded");
    const started = await client.run({ entry: "greet", input: { name: "Bea" } }, { background: true });
    const background = await client.join(started.id);
    expect(background.status).toBe("succeeded");
    const thread = await client.createThread({});
    const threaded = await client.runOnThread(thread.id, { entry: "greet", input: { name: "Cy" } });
    expect(threaded.status).toBe("succeeded");
    const db = pool();
    cleanups.push(() => db.end());
    for (const id of [sync.id, background.id, threaded.id]) {
      // Studio's row is settled and unowned, and core's record was saved (the managed completion's saveIfOwned) as succeeded.
      expect((await db.query("SELECT status, owner_attempt FROM studio_runs WHERE id = $1", [id])).rows[0]).toEqual({ status: "succeeded", owner_attempt: null });
      expect((await db.query("SELECT status FROM omega_workflow_runs WHERE id = $1", [id])).rows[0]).toEqual({ status: "succeeded" });
    }
  }, 120_000);

  it("a thread created on a managed Postgres revision is found by a run on that thread", async () => {
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(dir, "studio-thread.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    expect((await managed.ready()).phase).toBe("active");
    const client = new StudioClient({ baseUrl: `http://127.0.0.1:${port}`, token: bearer });
    const thread = await client.createThread({});
    const run = await client.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    expect(run.status).toBe("succeeded");
    const db = pool();
    cleanups.push(() => db.end());
    // The thread, the run's link to it and the run itself are all in Postgres.
    expect((await db.query("SELECT id FROM studio_threads WHERE id = $1", [thread.id])).rows).toHaveLength(1);
    expect((await db.query("SELECT thread_id FROM studio_run_links WHERE run_id = $1", [run.id])).rows[0]).toEqual({ thread_id: thread.id });
    expect((await db.query("SELECT status FROM studio_runs WHERE id = $1", [run.id])).rows[0]).toEqual({ status: "succeeded" });
  }, 120_000);
});
