// `omega serve --run-store-url`: run evaluate works on a URL as it does without one. A terminal run is scored by ANY server of
// the URL (its rows may exist only in Postgres), the evaluation is read back by every server, and a keyed evaluate stores
// exactly one evaluation per key. Without a URL the behaviour is unchanged, and a run that is not terminal still answers 409.
// The URL tests run only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { createRequire } from "node:module";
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

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-evaluate-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

async function serve(runStoreUrl: string | undefined) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, ...(runStoreUrl === undefined ? {} : { runStoreUrl }) } as AgentServerOptions);
  handles.push(handle);
  return { handle, token, client: new StudioClient({ baseUrl: handle.url, token }) };
}
type Served = Awaited<ReturnType<typeof serve>>;

const EVALUATORS = { evaluators: [{ kind: "workflow.status" }] };
const evaluationsRoute = (runId: string) => `/studio/v1/runs/${encodeURIComponent(runId)}/evaluations`;
const OTHER = { evaluators: [{ kind: "workflow.status", params: { status: "failed" } }] };
async function evaluateOf(server: Served, runId: string, key?: string, body: object = EVALUATORS) {
  const response = await fetch(`${server.handle.url}${evaluationsRoute(runId)}`, {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...(key === undefined ? {} : { "idempotency-key": key }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  return { status: response.status, text, json: (): Record<string, any> => JSON.parse(text) };
}
async function listOf(server: Served, runId: string): Promise<Array<Record<string, any>>> {
  const response = await fetch(`${server.handle.url}${evaluationsRoute(runId)}`, { headers: { authorization: `Bearer ${server.token}` } });
  expect(response.status).toBe(200);
  return ((await response.json()) as { evaluations: Array<Record<string, any>> }).evaluations;
}

async function withPg<T>(run: (pg: { query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }) => Promise<T>): Promise<T> {
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as
    { Pool: new (config: object) => { query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>; end(): Promise<void> } };
  const pg = new Pool({ connectionString: url! });
  try { return await run(pg); } finally { await pg.end(); }
}

async function storedEvaluations(runId: string): Promise<number> {
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as
    { Pool: new (config: object) => { query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>; end(): Promise<void> } };
  const pg = new Pool({ connectionString: url! });
  try { return (await pg.query(`SELECT 1 FROM ${SCHEMA}.studio_run_evaluations WHERE run_id = $1`, [runId])).rows.length; } finally { await pg.end(); }
}

describe.skipIf(url === undefined || url === "")("run evaluate on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("A-RUN-STARTED-AND-FINISHED-ON-ONE-SERVER-IS-EVALUATED-BY-ANOTHER-AND-LISTED-BY-THE-FIRST", async () => {
    const a = await serve(url), b = await serve(url);
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    expect(finished.status).toBe("succeeded");
    const evaluated = await evaluateOf(b, finished.id);
    expect(evaluated.status).toBe(201);
    expect(evaluated.json()).toMatchObject({ runId: finished.id, passed: true });
    expect(typeof evaluated.json().score).toBe("number");
    const fromA = await listOf(a, finished.id), fromB = await listOf(b, finished.id);
    expect(fromA.map((item) => item.id)).toEqual([evaluated.json().id]);
    expect(fromB.map((item) => item.id)).toEqual([evaluated.json().id]);
  }, 60_000);

  it("A-KEYED-EVALUATE-RETRIED-ON-ANOTHER-SERVER-ANSWERS-THE-SAME-RECORD-AND-STORES-ONE", async () => {
    const a = await serve(url), b = await serve(url);
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const first = await evaluateOf(a, finished.id, "key-eval-url");
    expect(first.status).toBe(201);
    const retry = await evaluateOf(b, finished.id, "key-eval-url");
    expect(retry.status).toBe(201);
    expect(retry.json().id).toBe(first.json().id);
    expect(retry.json().createdAt).toBe(first.json().createdAt);
    expect((await listOf(a, finished.id)).map((item) => item.id)).toEqual([first.json().id]);
    expect((await listOf(b, finished.id)).map((item) => item.id)).toEqual([first.json().id]);
  }, 60_000);

  it("THE-SAME-KEY-WITH-ANOTHER-EVALUATE-REQUEST-ANSWERS-422-AND-STORES-NOTHING", async () => {
    const a = await serve(url), b = await serve(url);
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const first = await evaluateOf(a, finished.id, "key-eval-other");
    expect(first.status).toBe(201);
    for (const server of [a, b]) {
      const refused = await evaluateOf(server, finished.id, "key-eval-other", OTHER);
      expect(refused.status).toBe(422);
      expect(refused.json().error.code).toBe("idempotency_conflict");
    }
    expect(await storedEvaluations(finished.id)).toBe(1);
    expect(await listOf(b, finished.id)).toEqual([first.json()]);
  }, 60_000);

  it("A-KEY-WHOSE-ROW-IS-GONE-STILL-REFUSES-ANOTHER-EVALUATE-REQUEST-AND-KEEPS-THE-FIRST-EVALUATION", async () => {
    const a = await serve(url), b = await serve(url);
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const first = await evaluateOf(a, finished.id, "key-eval-gone");
    expect(first.status).toBe(201);
    // The first attempt stored its evaluation, but its key row is gone (its server stopped before the answer; the lease lapsed).
    await withPg((pg) => pg.query(`DELETE FROM ${SCHEMA}.studio_write_keys WHERE key = $1`, ["key-eval-gone"]));
    const refused = await evaluateOf(b, finished.id, "key-eval-gone", OTHER);
    expect(refused.status).toBe(422);
    expect(await storedEvaluations(finished.id)).toBe(1);
    expect(await listOf(a, finished.id)).toEqual([first.json()]);
    // The same request with the key is still the first evaluation.
    const same = await evaluateOf(b, finished.id, "key-eval-gone");
    expect(same.status).toBe(201);
    expect(same.json()).toEqual(first.json());
  }, 60_000);

  it("A-KEY-WHOSE-ROW-IS-GONE-REFUSES-THE-SAME-EVALUATE-ON-ANOTHER-RUN-AND-STORES-NOTHING-FOR-IT", async () => {
    const a = await serve(url);
    const one = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const two = await a.client.run({ entry: "greet", input: { name: "Bob" } });
    const first = await evaluateOf(a, one.id, "key-eval-run");
    expect(first.status).toBe(201);
    await withPg((pg) => pg.query(`DELETE FROM ${SCHEMA}.studio_write_keys WHERE key = $1`, ["key-eval-run"]));
    const refused = await evaluateOf(a, two.id, "key-eval-run");
    expect(refused.status).toBe(422);
    expect(await listOf(a, two.id)).toEqual([]);
    expect(await listOf(a, one.id)).toEqual([first.json()]);
  }, 60_000);

  it("DELETING-A-RUN-REMOVES-ITS-EVALUATIONS-FROM-THE-RUN-STORE", async () => {
    const a = await serve(url), b = await serve(url);
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    expect((await evaluateOf(b, finished.id)).status).toBe(201);
    expect((await evaluateOf(a, finished.id)).status).toBe(201);
    expect(await storedEvaluations(finished.id)).toBe(2);
    const deleted = await fetch(`${b.handle.url}/studio/v1/runs/${encodeURIComponent(finished.id)}`, { method: "DELETE", headers: { authorization: `Bearer ${b.token}` } });
    expect(deleted.status).toBe(200);
    expect(await storedEvaluations(finished.id)).toBe(0);
  }, 60_000);

  it("A-RUN-THAT-IS-NOT-TERMINAL-STILL-ANSWERS-409 (guard)", async () => {
    const a = await serve(url), b = await serve(url);
    const started = await a.client.run({ entry: "wait", input: {} }, { background: true });
    for (const server of [a, b]) {
      const refused = await evaluateOf(server, started.id);
      expect(refused.status).toBe(409);
      expect(refused.json().error.code).toBe("run_not_terminal");
    }
  }, 60_000);
});

describe("run evaluate without a run store URL (guard)", () => {
  it("IS-UNCHANGED-WITHOUT-A-URL-A-FINISHED-RUN-IS-SCORED-ONCE-PER-KEY-AND-LISTED", async () => {
    const a = await serve(undefined);
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const first = await evaluateOf(a, finished.id, "key-eval-local");
    expect(first.status).toBe(201);
    expect(first.json()).toMatchObject({ runId: finished.id, passed: true });
    const retry = await evaluateOf(a, finished.id, "key-eval-local");
    expect(retry.status).toBe(201);
    expect(retry.json().id).toBe(first.json().id);
    const unkeyed = await evaluateOf(a, finished.id);
    expect(unkeyed.status).toBe(201);
    expect(unkeyed.json().id).not.toBe(first.json().id);
    expect((await listOf(a, finished.id)).map((item) => item.id).sort()).toEqual([first.json().id, unkeyed.json().id].sort());
  }, 60_000);

  it("THE-SAME-KEY-WITH-ANOTHER-EVALUATE-REQUEST-ANSWERS-422-WITHOUT-A-URL", async () => {
    const a = await serve(undefined);
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const first = await evaluateOf(a, finished.id, "key-eval-other-local");
    expect(first.status).toBe(201);
    const refused = await evaluateOf(a, finished.id, "key-eval-other-local", OTHER);
    expect(refused.status).toBe(422);
    expect(await listOf(a, finished.id)).toEqual([first.json()]);
  }, 60_000);

  it("A-RUN-THAT-IS-NOT-TERMINAL-ANSWERS-409-WITHOUT-A-URL", async () => {
    const a = await serve(undefined);
    const started = await a.client.run({ entry: "wait", input: {} }, { background: true });
    const refused = await evaluateOf(a, started.id);
    expect(refused.status).toBe(409);
    expect(refused.json().error.code).toBe("run_not_terminal");
  }, 60_000);
});
