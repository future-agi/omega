// WB02: mounts/langgraph/README.md reserves run metadata's generated IDs and excludes `created_by`.
// Exercise create, get and list against a real serve fixture to verify caller keys cannot override that projection.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { toLangGraphRun } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-run-metadata-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-api-key": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    return { status: response.status, json: await response.json() };
  };
  return { call };
}

it("WB02-preserves generated run metadata on create, get and list", { timeout: 60_000 }, async () => {
  const { call } = await serve();
  const assistant = await call("POST", "/assistants", { graph_id: "greet", name: "Reserved run metadata" });
  expect(assistant).toMatchObject({ status: 200, json: { graph_id: "greet", assistant_id: expect.any(String) } });
  const assistantId = assistant.json.assistant_id;

  const threadId = "wb02-metadata";
  expect(await call("POST", "/threads", { thread_id: threadId })).toMatchObject({ status: 200, json: { thread_id: threadId } });
  const runsPath = `/threads/${threadId}/runs`;
  const created = await call("POST", runsPath, {
    assistant_id: assistantId, input: { name: "x" },
    metadata: { graph_id: "spoof-graph", assistant_id: "spoof-assistant", created_by: "mallory", k: "v" }
  });
  expect(created).toMatchObject({ status: 200, json: { run_id: expect.any(String) } });
  const runId = created.json.run_id;
  const got = await call("GET", `${runsPath}/${runId}`);
  expect(got).toMatchObject({ status: 200, json: { run_id: runId } });
  const listed = await call("GET", runsPath);
  expect(listed).toMatchObject({ status: 200, json: expect.arrayContaining([expect.objectContaining({ run_id: runId })]) });
  const listedRun = listed.json.find((run: { run_id: string }) => run.run_id === runId);

  for (const [route, run] of [["create", created.json], ["get", got.json], ["list", listedRun]] as const) {
    expect.soft(run.metadata, route).toMatchObject({ graph_id: "greet", assistant_id: assistantId, k: "v" });
    expect.soft(run.metadata, route).not.toHaveProperty("created_by");
  }
});

it("WB02-a plain entry's run answers the generated ids on thread create/get/list, stateless create and batch", { timeout: 60_000 }, async () => {
  const { call } = await serve();
  const spoof = { graph_id: "spoof-graph", assistant_id: "spoof-assistant", created_by: "mallory", k: "v" };
  expect(await call("POST", "/threads", { thread_id: "wb02-plain" })).toMatchObject({ status: 200 });
  const created = await call("POST", "/threads/wb02-plain/runs", { assistant_id: "greet", input: { name: "x" }, metadata: spoof });
  expect(created).toMatchObject({ status: 200, json: { run_id: expect.any(String) } });
  const got = await call("GET", `/threads/wb02-plain/runs/${created.json.run_id}`);
  const listed = await call("GET", "/threads/wb02-plain/runs");
  const stateless = await call("POST", "/runs", { assistant_id: "greet", input: { name: "y" }, metadata: spoof });
  const batch = await call("POST", "/runs/batch", [{ assistant_id: "greet", input: { name: "z" }, metadata: spoof }]);
  expect([got.status, listed.status, stateless.status, batch.status]).toEqual([200, 200, 200, 200]);
  expect(batch.json).toHaveLength(1);
  const runs = [["thread create", created.json], ["thread get", got.json], ["stateless create", stateless.json], ["batch", batch.json[0]],
    ...listed.json.map((run: unknown) => ["thread list", run] as const)] as const;
  for (const [route, run] of runs) {
    expect.soft(run.metadata, route).toMatchObject({ graph_id: "greet", assistant_id: "greet", k: "v" });
    expect.soft(run.metadata, route).not.toHaveProperty("created_by");
  }
});

it("WB02-only the exact reserved keys are dropped; a run with a request but no metadata answers the generated ids alone", () => {
  const run = (extra: Record<string, unknown>) => ({ id: "r1", threadId: "t1", entryId: "ask", status: "succeeded", createdAt: "c", updatedAt: "u", ...extra }) as never;
  const metadata = JSON.parse('{"Graph_ID":"a","graph_id ":"b","assistant_id":"g","created_by":"h","graph_id":"i","k":"v"}');
  const wire = JSON.parse(JSON.stringify(toLangGraphRun(run({ request: { metadata } })))) as { metadata: Record<string, unknown> };
  expect(wire.metadata).toEqual({ graph_id: "ask", assistant_id: "ask", Graph_ID: "a", "graph_id ": "b", k: "v" });
  expect((toLangGraphRun(run({ request: { input: { a: 1 } } })) as { metadata: unknown }).metadata).toEqual({ graph_id: "ask", assistant_id: "ask" });
});
