// A dataset row kept from a run's step (addDatasetRow, POST /studio/v1/datasets/{datasetName}/rows with a body
// `{ step: { runId, nodeId, superstep? } }`) copies that run's input and answer into the dataset. Under omega serve the
// run it names is owner-checked like the row's preview (previewDatasetRow, GET /studio/v1/runs/{runId}/test-row): a
// caller the policy refuses the preview is refused the same way, before Studio reads the run or writes the row. Real
// front, policy, Studio and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../.omega/", import.meta.url));
const TOKEN = "synthetic-dataset-step-row-auth-token-00000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials. A created thread is stamped with its creator; a run is read
// only by the owner of its thread; requests with no run or thread context (datasets) are allowed.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
    auth: { '*': request => {
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: request.principal.id } };
      const context = request.resourceContext;
      if (!context || context.kind === 'unsupported') return { allow: true };
      return context.state === 'linked' || context.state === 'found'
        ? (context.metadata.owner === request.principal.id ? { allow: true } : { allow: false, status: 404, reason: 'No such run here' })
        : { allow: false, status: 404, reason: 'No such run here' };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "dataset-step-row-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  // One thread and one finished greet run per user; the input names the user so a leak of it is visible.
  const run = async (user: string, input: string) => {
    const thread = await call("POST", "/studio/v1/threads", user, {});
    expect(thread.status).toBe(201);
    const threadId = (await thread.json() as { id: string }).id;
    const started = await call("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, user, { entry: "greet", input });
    expect(started.status).toBe(200);
    const body = await started.json() as { id: string; status: string };
    expect(body.status).toBe("succeeded");
    return body.id;
  };
  const rows = async (user: string, name: string) => {
    const response = await call("GET", `/studio/v1/datasets/${name}`, user);
    return { status: response.status, text: await response.text() };
  };
  return { call, run, rows };
}

/** Status, code and the whole body: the refusal a caller sees, compared as it is sent. */
async function seen(response: Response) {
  const text = await response.text();
  return { status: response.status, text, code: (JSON.parse(text) as { error?: { code?: unknown } }).error?.code };
}

it("refuses a row kept from another user's run exactly as the preview of that run, and writes nothing", async () => {
  const f = await fixture();
  const alices = await f.run("alice", "Ada Secretworth");
  const bobs = await f.run("bob", "Bob");
  // Bob's own dataset already has a row, so "unchanged" is a real comparison, not two 404s.
  expect((await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", { input: "seed", output: "kept" })).status).toBe(201);
  const before = await f.rows("bob", "bobs");
  expect(before.status).toBe(200);

  const preview = await seen(await f.call("GET", `/studio/v1/runs/${encodeURIComponent(alices)}/test-row?nodeId=greeter`, "bob"));
  expect(preview.status).toBe(404);
  expect(preview.text).not.toContain("Secretworth");

  for (const body of [
    { step: { runId: alices, nodeId: "greeter" } },
    { step: { runId: alices, nodeId: "greeter", superstep: 1 } },
    // Edited first: the refusal is the same whether or not the run has that node, so it tells Bob nothing.
    { step: { runId: alices, nodeId: "greeter" }, edited: { input: "mine", output: "mine" } },
    { step: { runId: alices, nodeId: "no-such-node" }, edited: { input: "mine" } }
  ]) {
    const refused = await seen(await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", body));
    expect(refused, JSON.stringify(body)).toEqual(preview);
    expect(refused.text).not.toContain("Secretworth");
  }
  // A dataset that does not exist yet is not created by a refused row either.
  expect(await seen(await f.call("POST", "/studio/v1/datasets/fresh/rows", "bob", { step: { runId: alices, nodeId: "greeter" } }))).toEqual(preview);
  expect((await f.rows("bob", "fresh")).status).toBe(404);
  const after = await f.rows("bob", "bobs");
  expect(after).toEqual(before);
  expect(after.text).not.toContain("Secretworth");

  // Bob keeps a step of his own run, and a plain row; Alice keeps a step of hers.
  expect((await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", { step: { runId: bobs, nodeId: "greeter" } })).status).toBe(201);
  expect((await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob",
    { step: { runId: bobs, nodeId: "greeter" }, edited: { input: "Bob again" } })).status).toBe(201);
  expect((await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", { input: "plain", output: "row" })).status).toBe(201);
  const own = await f.call("POST", "/studio/v1/datasets/alices/rows", "alice", { step: { runId: alices, nodeId: "greeter" } });
  expect(own.status).toBe(201);
  expect(await own.text()).toContain("Secretworth");
  const kept = await f.rows("bob", "bobs");
  expect(kept.status).toBe(200);
  expect((JSON.parse(kept.text) as { rows: unknown[] }).rows).toHaveLength(4);
  expect(kept.text).not.toContain("Secretworth");
}, 60_000);

it("refuses a row kept from a run no one owns (unknown id) like its preview, not as a 422 or 404 from Studio", async () => {
  const f = await fixture();
  const preview = await seen(await f.call("GET", "/studio/v1/runs/no-such-run/test-row?nodeId=greeter", "bob"));
  expect(preview.status).toBe(404);
  expect(await seen(await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", { step: { runId: "no-such-run", nodeId: "greeter" } }))).toEqual(preview);
  expect(await seen(await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob",
    { step: { runId: "no-such-run", nodeId: "greeter" }, edited: { input: "x" } }))).toEqual(preview);
  expect((await f.rows("bob", "bobs")).status).toBe(404);
}, 60_000);

it("leaves a malformed row request to Studio's own validation", async () => {
  const f = await fixture();
  const bad = await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", { step: { runId: 5, nodeId: "greeter" } });
  expect(bad.status).toBe(400);
  expect((await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", "{")).status).toBe(400);
  // A run id that is not well-formed Unicode names no run: an ordinary answer from Studio, never a front 500, and no row.
  const lone = await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", '{"step":{"runId":"\\ud800","nodeId":"greeter"}}');
  expect(lone.status).toBeGreaterThanOrEqual(400);
  expect(lone.status).toBeLessThan(500);
  expect((await f.rows("bob", "bobs")).status).toBe(404);
}, 60_000);

it("refuses a row kept from a run id that is not well-formed Unicode like the preview of an unknown run, never forwarding it unchecked", async () => {
  const f = await fixture();
  const preview = await seen(await f.call("GET", "/studio/v1/runs/no-such-run/test-row?nodeId=greeter", "bob"));
  expect(preview.status).toBe(404);
  for (const runId of ["\\ud800", "ok\\udc00", "\\ud800\\ud800"]) {
    const refused = await seen(await f.call("POST", "/studio/v1/datasets/bobs/rows", "bob", `{"step":{"runId":"${runId}","nodeId":"greeter"}}`));
    expect(refused, runId).toEqual(preview);
  }
  expect((await f.rows("bob", "bobs")).status).toBe(404);
}, 60_000);
