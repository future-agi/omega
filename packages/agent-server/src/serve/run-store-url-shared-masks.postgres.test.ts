// `omega serve --run-store-url`: servers of one deployment share their mask set through the run store, encrypted under the
// deployment's mask key (OMEGA_RUN_STORE_MASK_KEY). Server A knows a value (its project env declares it) and stores a run whose
// tool output carries it; server B, of the same deployment but a project that no longer declares it (a later revision), reads
// and streams that run masked. A server with another key, or none, refuses the run instead of sending it unmasked; a reload
// that fails sends nothing. Real servers on one real Postgres schema; only when OMEGA_TEST_POSTGRES_URL names a database.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
// Inside the package (its ignored .omega/), so a project copy resolves the workspace's @omega packages as the fixture does.
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
// Synthetic values only.
const KNOWN_ON_A = "synthetic-rotated-greeting-4c1e2a7b9d";
const KNOWN_ON_B = "synthetic-current-greeting-8f03b6e5a1";
const KEY = "a".repeat(32) + "0123456789abcdef0123456789abcdef";
const OTHER_KEY = "b".repeat(32) + "fedcba9876543210fedcba9876543210";
const KEYLESS_REFUSAL = "This server has no mask key, so it can't show runs other servers executed. Set OMEGA_RUN_STORE_MASK_KEY on every server that shares this run store.";
const UNSCOPED_REFUSAL = "This run was executed before this deployment's servers shared a mask set, so only the server that executed it can show it.";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { await mkdir(SCRATCH, { recursive: true }); dir = await mkdtemp(path.join(SCRATCH, "shared-masks-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

/** A copy of the fixture whose project env declares SERVE_FIXTURE_GREETING = `greeting` (so the server masks that value). */
async function project(label: string, greeting: string): Promise<string> {
  const root = path.join(dir, `${label}-${Math.random().toString(36).slice(2)}`);
  await cp(FIXTURE, root, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(root, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ ...manifest, env: { SERVE_FIXTURE_GREETING: greeting } }, null, 2));
  return root;
}

async function serve(label: string, greeting: string, key: string | undefined, storePath?: string, projectPath?: string) {
  const token = mintServeToken();
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.OMEGA_RUN_STORE_MASK_KEY;
  if (key !== undefined) env.OMEGA_RUN_STORE_MASK_KEY = key;
  const handle = await startAgentServer({
    projectPath: projectPath ?? await project(label, greeting), port: 0, token,
    storePath: storePath ?? path.join(dir, `${label}-${Math.random().toString(36).slice(2)}.sqlite`),
    runStoreUrl: url!, env
  });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${handle.url}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
    });
    return { status: response.status, text: await response.text() };
  };
  return { handle, token, call, client: new StudioClient({ baseUrl: handle.url, token }) };
}

/** Runs env-probe to its end on `server`; its stored tool output carries the server's greeting. */
async function probeRun(server: Awaited<ReturnType<typeof serve>>): Promise<string> {
  const run = await server.client.run({ entry: "env-probe", input: {} });
  expect(run.status).toBe("succeeded");
  return run.id;
}

/** A stream's text until it ends or `ms` passes (a stream that stays open is cut there). */
async function streamText(server: Awaited<ReturnType<typeof serve>>, route: string, ms: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  let text = "";
  try {
    const response = await fetch(`${server.handle.url}${route}`, { headers: { authorization: `Bearer ${server.token}` }, signal: controller.signal });
    const reader = response.body!.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; text += Buffer.from(value).toString("utf8"); }
  } catch { /* cut at ms */ } finally { clearTimeout(timer); }
  return text;
}

/** A pending wait on `runId` whose input carries `input`, written through the run store's own interrupt rows. */
async function seedWait(runId: string, key: string, input: unknown): Promise<string> {
  const testing = await import("@omega/studio/testing") as unknown as { createPostgresStudioRunStore(url: string, options: { schema: string }): Promise<{
    interrupts: { upsert(projection: object, at: string): Promise<{ id: string }> }; close(): Promise<void> }> };
  const store = await testing.createPostgresStudioRunStore(url!, { schema: SCHEMA });
  try {
    const at = new Date().toISOString();
    return (await store.interrupts.upsert({ runId, workflowId: "env-probe", kind: "wait", nodeId: "probe", label: null, key, checkpointId: "cp-seed",
      reason: "seeded", input, answerSchema: null, breakpoint: null, expiresAt: null, since: at }, at)).id;
  } finally { await store.close(); }
}

async function admin(statement: string, values: unknown[] = []) {
  const pg = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as {
    Client: new (config: { connectionString: string }) => { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
  };
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  try { return (await client.query(statement, values)).rows; } finally { await client.end(); }
}

describe.skipIf(url === undefined || url === "")("servers on one run store URL share an encrypted mask set (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { await admin(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`); });

  it("a value server A masks is masked by server B of the same key, in a run read and in the run's stream", async () => {
    // B is up before A exists: B can only learn A's value from the reload before each answer, never from its own start.
    const b = await serve("b", KNOWN_ON_B, KEY);
    const a = await serve("a", KNOWN_ON_A, KEY);
    const runId = await probeRun(a);
    const read = await b.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status, read.text.slice(0, 300)).toBe(200);
    expect(read.text).not.toContain(KNOWN_ON_A);
    expect(read.text).toContain("[redacted]");
    const stream = await b.call("GET", `/studio/v1/runs/${runId}/stream`);
    expect(stream.status).toBe(200);
    expect(stream.text).not.toContain(KNOWN_ON_A);
  });

  it("the stored mask rows never hold the value or any form of it, and another key reads none of them", async () => {
    const a = await serve("a", KNOWN_ON_A, KEY);
    await probeRun(a);
    const rows = await admin(`SELECT encode(value_id, 'hex') AS id, encode(nonce, 'hex') AS nonce, encode(ciphertext, 'hex') AS ciphertext,
      encode(ciphertext, 'escape') AS raw, encode(ciphertext, 'base64') AS b64 FROM "${SCHEMA}".studio_secret_masks`);
    expect(rows.length).toBeGreaterThan(0);
    const forms = [KNOWN_ON_A, Buffer.from(KNOWN_ON_A).toString("hex"), Buffer.from(KNOWN_ON_A).toString("base64"), encodeURIComponent(KNOWN_ON_A)];
    const stored = JSON.stringify(rows);
    for (const form of forms) expect(stored).not.toContain(form);
    // Another deployment's key: the rows are not its own, so its run is refused rather than shown with what it cannot open.
    const c = await serve("c", KNOWN_ON_B, OTHER_KEY);
    const runs = (await admin(`SELECT id FROM "${SCHEMA}".studio_runs`)).map((row) => String(row.id));
    const read = await c.call("GET", `/studio/v1/runs/${runs[0]}`);
    expect(read.status).toBe(409);
    expect(read.text).not.toContain(KNOWN_ON_A);
  });

  it("a server without the key refuses a run another server executed, with the fixed sentence, and still shows its own", async () => {
    const a = await serve("a", KNOWN_ON_A, undefined);
    const runId = await probeRun(a);
    const d = await serve("d", KNOWN_ON_B, undefined);
    const read = await d.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status).toBe(409);
    expect((JSON.parse(read.text) as { error: { message: string } }).error.message).toBe(KEYLESS_REFUSAL);
    expect(read.text).not.toContain(KNOWN_ON_A);
    const stream = await d.call("GET", `/studio/v1/runs/${runId}/stream`);
    expect(stream.text).not.toContain(KNOWN_ON_A);
    // Its own run: shown as before, masked with what it knows.
    const own = await probeRun(d);
    const mine = await d.call("GET", `/studio/v1/runs/${own}`);
    expect(mine.status).toBe(200);
    expect(mine.text).not.toContain(KNOWN_ON_B);
  });

  it("a keyless server refuses the interrupt list, stream and read when a row is another server's run, and lists its own", async () => {
    const b = await serve("b", KNOWN_ON_B, undefined);
    const own = await probeRun(b);
    await seedWait(own, "own-wait", { note: "own" });
    // A wait seeded on a finished run is withdrawn when the list syncs it: status=all lists it with its payload.
    const mine = await b.call("GET", "/studio/v1/interrupts?status=all");
    expect(mine.status, mine.text.slice(0, 300)).toBe(200);
    expect(mine.text).toContain(own);
    const a = await serve("a", KNOWN_ON_A, undefined);
    const theirs = await probeRun(a);
    const id = await seedWait(theirs, "their-wait", { carried: KNOWN_ON_A });
    const list = await b.call("GET", "/studio/v1/interrupts?status=all");
    expect(list.status).toBe(409);
    expect((JSON.parse(list.text) as { error: { message: string } }).error.message).toBe(KEYLESS_REFUSAL);
    expect(list.text).not.toContain(KNOWN_ON_A);
    const one = await b.call("GET", `/studio/v1/interrupts/${encodeURIComponent(id)}`);
    expect(one.status).toBe(409);
    expect(one.text).not.toContain(KNOWN_ON_A);
    const stream = await streamText(b, "/studio/v1/interrupts/stream", 8_000);
    expect(stream).toContain(KEYLESS_REFUSAL);
    expect(stream).not.toContain(KNOWN_ON_A);
    const batch = await b.call("POST", "/studio/v1/interrupts/resolve", { resolutions: [{ interruptId: id, decision: "approve" }] });
    expect(batch.status).toBe(409);
    expect(batch.text).not.toContain(KNOWN_ON_A);
  });

  it("a keyless server refuses a thread's state, history and a run's calls when another server executed the runs; that server shows them", async () => {
    const a = await serve("a", KNOWN_ON_A, undefined);
    const created = await a.call("POST", "/studio/v1/threads", {});
    expect(created.status).toBe(201);
    const threadId = (JSON.parse(created.text) as { id: string }).id;
    const ran = await a.call("POST", `/studio/v1/threads/${threadId}/runs`, { entry: "env-probe", input: {} });
    expect(ran.status, ran.text.slice(0, 300)).toBe(200);
    const runId = (JSON.parse(ran.text) as { id: string }).id;
    const d = await serve("d", KNOWN_ON_B, undefined);
    for (const route of [`/studio/v1/threads/${threadId}/state`, `/studio/v1/threads/${threadId}/history`, `/studio/v1/runs/${runId}/calls`]) {
      const read = await d.call("GET", route);
      expect(read.status, route).toBe(409);
      expect((JSON.parse(read.text) as { error: { message: string } }).error.message, route).toBe(KEYLESS_REFUSAL);
      expect(read.text, route).not.toContain(KNOWN_ON_A);
    }
    expect((await a.call("GET", `/studio/v1/threads/${threadId}/state`)).status).toBe(200);
  });

  it("a run stored with no mask scope is shown only by the server that executed it (keyless servers)", async () => {
    const a = await serve("a", KNOWN_ON_A, undefined);
    const runId = await probeRun(a);
    await admin(`UPDATE "${SCHEMA}".studio_runs SET mask_scope = NULL WHERE id = $1`, [runId]);
    const b = await serve("b", KNOWN_ON_B, undefined);
    const read = await b.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status).toBe(409);
    expect((JSON.parse(read.text) as { error: { message: string } }).error.message).toBe(KEYLESS_REFUSAL);
    expect(read.text).not.toContain(KNOWN_ON_A);
    const own = await a.call("GET", `/studio/v1/runs/${runId}`);
    expect(own.status).toBe(200);
    expect(own.text).not.toContain(KNOWN_ON_A);
  });

  it("at a cutover, a run stored with no mask scope is refused by the next revision with the same key and shown by the one that ran it", async () => {
    const a = await serve("a", KNOWN_ON_A, KEY);
    const runId = await probeRun(a);
    await admin(`UPDATE "${SCHEMA}".studio_runs SET mask_scope = NULL WHERE id = $1`, [runId]);
    const b = await serve("b", KNOWN_ON_B, KEY);
    const read = await b.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status).toBe(409);
    expect((JSON.parse(read.text) as { error: { message: string } }).error.message).toBe(UNSCOPED_REFUSAL);
    expect(read.text).not.toContain(KNOWN_ON_A);
    const stream = await streamText(b, `/studio/v1/runs/${runId}/stream`, 8_000);
    expect(stream).not.toContain(KNOWN_ON_A);
    const own = await a.call("GET", `/studio/v1/runs/${runId}`);
    expect(own.status).toBe(200);
    expect(own.text).not.toContain(KNOWN_ON_A);
  });

  it("a keyless single server restarted on the same local file still shows the runs it executed (its scope survives the restart)", async () => {
    const storePath = path.join(dir, `single-${Math.random().toString(36).slice(2)}.sqlite`);
    const projectPath = await project("single", KNOWN_ON_A);
    const first = await serve("single", KNOWN_ON_A, undefined, storePath, projectPath);
    const runId = await probeRun(first);
    await first.handle.close();
    handles.splice(handles.indexOf(first.handle), 1);
    const again = await serve("single", KNOWN_ON_A, undefined, storePath, projectPath);
    const read = await again.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status, read.text.slice(0, 300)).toBe(200);
    expect(read.text).not.toContain(KNOWN_ON_A);
  });

  it("a run stored with no mask scope (an earlier release's) stays shown by the keyless server whose local file started it, across a restart; another keyless server refuses it", async () => {
    const storePath = path.join(dir, `prior-${Math.random().toString(36).slice(2)}.sqlite`);
    const projectPath = await project("prior", KNOWN_ON_A);
    const first = await serve("prior", KNOWN_ON_A, undefined, storePath, projectPath);
    const runId = await probeRun(first);
    // As an earlier release left it: no scope on the run.
    await admin(`UPDATE "${SCHEMA}".studio_runs SET mask_scope = NULL WHERE id = $1`, [runId]);
    await first.handle.close();
    handles.splice(handles.indexOf(first.handle), 1);
    const again = await serve("prior", KNOWN_ON_A, undefined, storePath, projectPath);
    const read = await again.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status, read.text.slice(0, 300)).toBe(200);
    expect(read.text).not.toContain(KNOWN_ON_A);
    const other = await serve("other", KNOWN_ON_B, undefined);
    const refused = await other.call("GET", `/studio/v1/runs/${runId}`);
    expect(refused.status).toBe(409);
    expect((JSON.parse(refused.text) as { error: { message: string } }).error.message).toBe(KEYLESS_REFUSAL);
    expect(refused.text).not.toContain(KNOWN_ON_A);
  });

  it("a server with the key keeps the strict rule: on the same local file (a shared /data) it still refuses a run with no mask scope", async () => {
    const storePath = path.join(dir, `data-${Math.random().toString(36).slice(2)}.sqlite`);
    const a = await serve("data-a", KNOWN_ON_A, KEY, storePath);
    const runId = await probeRun(a);
    await admin(`UPDATE "${SCHEMA}".studio_runs SET mask_scope = NULL WHERE id = $1`, [runId]);
    await a.handle.close();
    handles.splice(handles.indexOf(a.handle), 1);
    const b = await serve("data-b", KNOWN_ON_B, KEY, storePath);
    const read = await b.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status).toBe(409);
    expect((JSON.parse(read.text) as { error: { message: string } }).error.message).toBe(UNSCOPED_REFUSAL);
    expect(read.text).not.toContain(KNOWN_ON_A);
  });

  it("a mask reload that fails sends nothing: the read is a 503 with no run content", async () => {
    const b = await serve("b", KNOWN_ON_B, KEY);
    const a = await serve("a", KNOWN_ON_A, KEY);
    const runId = await probeRun(a);
    await admin(`ALTER TABLE "${SCHEMA}".studio_secret_masks RENAME TO studio_secret_masks_gone`);
    const read = await b.call("GET", `/studio/v1/runs/${runId}`);
    expect(read.status).toBe(503);
    expect(read.text).not.toContain(KNOWN_ON_A);
    expect(read.text).not.toContain("SERVE_FIXTURE");
  });
});
