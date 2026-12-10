// `omega serve --run-store-url`: a keyed run cancel or run evaluate acts outside the run store, so its write and its stored
// answer are separate commits. A server that stops between them used to leave the key in flight (409) for 24 hours; a
// retry now gets the answer the first attempt would have given. A request racing a live first attempt is unchanged.
// Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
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

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-keyed-actions-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

async function serve(storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`)) {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url! } as AgentServerOptions);
  handles.push(handle);
  return { handle, token, storePath, client: new StudioClient({ baseUrl: handle.url, token }) };
}
type Served = Awaited<ReturnType<typeof serve>>;

/** A keyed POST to a run's cancel or evaluations route. */
async function keyedPost(server: Served, route: string, key: string, body?: unknown) {
  const response = await fetch(`${server.handle.url}${route}`, {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "idempotency-key": key, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  return { status: response.status, replayed: response.headers.get("idempotent-replayed"), text, json: (): Record<string, any> => JSON.parse(text) };
}
const cancelOf = (server: Served, runId: string, key: string) => keyedPost(server, `/studio/v1/runs/${encodeURIComponent(runId)}/cancel`, key);
const EVALUATORS = { evaluators: [{ kind: "workflow.status" }] };
const evaluateOf = (server: Served, runId: string, key: string, body: unknown = EVALUATORS) =>
  keyedPost(server, `/studio/v1/runs/${encodeURIComponent(runId)}/evaluations`, key, body);

type Pg = { query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>; end(): Promise<void> };
async function withPg<T>(body: (pg: Pg) => Promise<T>): Promise<T> {
  const { Pool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => Pg };
  const pg = new Pool({ connectionString: url! });
  try { return await body(pg); } finally { await pg.end(); }
}
const postgresKeys = (key: string) => withPg(async (pg) => (await pg.query(`SELECT * FROM ${SCHEMA}.studio_write_keys WHERE key = $1`, [key])).rows);

/**
 * A server that stops after the write and before its stored answer: completing the key fails and the reservation cannot be
 * released, so the row is left exactly as a crashed server leaves it (pending), and the request fails. `restart` lifts the
 * fault, as a new server on the same URL has none of it.
 */
async function crashAfterWrite<T>(attempt: () => Promise<T>): Promise<T> {
  await withPg(async (pg) => {
    await pg.query(`CREATE OR REPLACE FUNCTION ${SCHEMA}.stop_before_answer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN IF OLD.status IS NULL THEN RAISE EXCEPTION 'server stopped'; END IF; RETURN OLD; END IF;
        IF NEW.status IS NOT NULL THEN RAISE EXCEPTION 'server stopped'; END IF; RETURN NEW;
      END $$`);
    await pg.query(`CREATE TRIGGER stop_before_answer BEFORE UPDATE OR DELETE ON ${SCHEMA}.studio_write_keys FOR EACH ROW EXECUTE FUNCTION ${SCHEMA}.stop_before_answer()`);
  });
  try { return await attempt(); } finally {
    await withPg((pg) => pg.query(`DROP TRIGGER IF EXISTS stop_before_answer ON ${SCHEMA}.studio_write_keys`));
  }
}

/** Retries with the same key until the key is no longer in flight, for as long as an abandoned key may take to be given up. */
async function retryUntilNotInFlight(send: () => ReturnType<typeof keyedPost>, deadlineMs = 90_000) {
  const until = Date.now() + deadlineMs;
  let last = await send();
  while (last.status === 409 && last.text.includes("idempotency_in_flight") && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    last = await send();
  }
  return last;
}

describe.skipIf(url === undefined || url === "")("keyed run cancel and evaluate on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("A-KEYED-CANCEL-LEFT-IN-FLIGHT-BY-A-STOPPED-SERVER-IS-ANSWERED-ON-RETRY", async () => {
    const a = await serve(), b = await serve();
    const started = await a.client.run({ entry: "wait", input: {} }, { background: true });
    const first = await crashAfterWrite(() => cancelOf(a, started.id, "key-ka-cancel"));
    // The cancel reached the run, but the server stopped before its answer was stored: the key is pending, as a crash leaves it.
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect((await a.client.getRun(started.id)).status).toBe("cancelled");
    expect(await postgresKeys("key-ka-cancel")).toMatchObject([{ status: null, body_json: null }]);
    // A retry with the same key, on another server of the URL, is not refused in flight for 24 hours: it gets the cancel answer.
    const retry = await retryUntilNotInFlight(() => cancelOf(b, started.id, "key-ka-cancel"));
    expect(retry.status).toBe(200);
    expect(retry.json().status).toBe("cancelled");
    expect(retry.json().id).toBe(started.id);
    // One answer per key: the next retry replays it.
    const replay = await cancelOf(a, started.id, "key-ka-cancel");
    expect(replay).toMatchObject({ status: 200, replayed: "true", text: retry.text });
    expect(await postgresKeys("key-ka-cancel")).toMatchObject([{ status: 200 }]);
  }, 150_000);

  it("A-KEYED-EVALUATE-LEFT-IN-FLIGHT-BY-A-STOPPED-SERVER-IS-ANSWERED-ONCE-ON-RETRY", async () => {
    const a = await serve();
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    expect(finished.status).toBe("succeeded");
    const list = async (server: Served) => ((await (await fetch(`${server.handle.url}/studio/v1/runs/${encodeURIComponent(finished.id)}/evaluations`, {
      headers: { authorization: `Bearer ${server.token}` } })).json()) as { evaluations: Array<{ id: string }> }).evaluations;
    const first = await crashAfterWrite(() => evaluateOf(a, finished.id, "key-ka-evaluate"));
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect(await list(a)).toHaveLength(1);
    expect(await postgresKeys("key-ka-evaluate")).toMatchObject([{ status: null, body_json: null }]);
    // The server restarts on its own file; the retry gets the evaluation the first attempt stored, and no second one is made.
    await a.handle.close();
    handles.splice(handles.indexOf(a.handle), 1);
    const restarted = await serve(a.storePath);
    const retry = await retryUntilNotInFlight(() => evaluateOf(restarted, finished.id, "key-ka-evaluate"));
    expect(retry.status).toBe(201);
    const evaluations = await list(restarted);
    expect(evaluations).toHaveLength(1);
    expect(retry.json().id).toBe(evaluations[0]!.id);
    expect(retry.json().runId).toBe(finished.id);
    const replay = await evaluateOf(restarted, finished.id, "key-ka-evaluate");
    expect(replay).toMatchObject({ status: 201, replayed: "true", text: retry.text });
    expect(await list(restarted)).toHaveLength(1);
  }, 150_000);

  it("A-CONCURRENT-SAME-KEY-REQUEST-DURING-A-LIVE-FIRST-CANCEL-IS-REFUSED-IN-FLIGHT-THEN-REPLAYED (guard)", async () => {
    const a = await serve();
    const started = await a.client.run({ entry: "wait", input: {} }, { background: true });
    // The wait step ignores the abort, so the first cancel is still being handled while its key is pending.
    const firstRequest = cancelOf(a, started.id, "key-ka-live");
    const until = Date.now() + 10_000;
    while ((await postgresKeys("key-ka-live")).length === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    const racing = await cancelOf(a, started.id, "key-ka-live");
    expect(racing.status).toBe(409);
    expect(racing.json().error.code).toBe("idempotency_in_flight");
    const first = await firstRequest;
    expect(first.status).toBe(200);
    expect(first.replayed).toBeNull();
    const replay = await cancelOf(a, started.id, "key-ka-live");
    expect(replay).toMatchObject({ status: 200, replayed: "true", text: first.text });
  }, 60_000);

  it("THE-SAME-KEY-WITH-ANOTHER-REQUEST-STILL-ANSWERS-422 (guard)", async () => {
    const a = await serve();
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const first = await evaluateOf(a, finished.id, "key-ka-422");
    expect(first.status).toBe(201);
    const other = await evaluateOf(a, finished.id, "key-ka-422", { evaluators: [{ kind: "workflow.status" }, { kind: "workflow.status" }] });
    expect(other.status).toBe(422);
    expect(other.text).toContain("idempotency_conflict");
  }, 60_000);
});
