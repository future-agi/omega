// Scoped datasets through the real serve front, proxy, Studio worker and SQLite store, with a project auth policy that
// stamps a dataset's owner on the write that creates it and scopes every dataset operation (and the experiments that name
// a dataset) to that owner. A dataset's name is unique within a scope, not across them: a scoped caller never sees, reads,
// changes or deletes another scope's dataset, nor an unstamped one, and learns nothing of it from a write or an experiment.
// An unscoped caller (handlers configured) sees only the unstamped datasets.
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-datasets-scope-auth-token-0000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example. `root` is unscoped.
// `mallory` is filtered to alice but would stamp bob; `nostamp` is filtered and stamps nothing: both creates are refused.
const POLICY = `
  const WRITES = ['addDatasetRow', 'addDatasetRows'];
  const SCOPED = ['listDatasets', 'getDataset', 'deleteDataset', 'updateDatasetRow', 'deleteDatasetRow', 'startExperiment', 'listExperiments', 'getExperiment', 'compareExperiments'];
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (user === 'root') return { allow: true };
      if (WRITES.includes(request.operationId)) {
        if (user === 'mallory') return { allow: true, filter: { owner: 'alice' }, metadata: { owner: 'bob' } };
        if (user === 'nostamp') return { allow: true, filter: { owner: 'nostamp' } };
        return { allow: true, filter: { owner: user }, metadata: { owner: user } };
      }
      if (SCOPED.includes(request.operationId)) return { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };
`;

const experiment = (id: string, dataset: string, key?: string) => ({
  protocol: "studio-experiments/1", id, name: id, dataset, entryId: "greet", preset: null,
  status: "completed", total: 1, done: 1, scored: 1, passed: 1, score: 1, createdAt: at, updatedAt: at, endedAt: at, problem: null,
  evaluators: [{ kind: "workflow.status" }],
  ...(key === undefined ? {} : { datasetKey: key }),
  results: [{ index: 0, rowId: "row_legacy", status: "scored", runId: "run_x", runStatus: "succeeded", score: 1, passed: true, judges: [], error: null }],
  owner: { pid: process.pid, server: "studio_server_seed" }
});

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "datasets-scope-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(await realpath(dir), "runs.sqlite");
  // A dataset written before datasets were stamped has a file and no stamp; experiments name datasets by name.
  const side = `${storePath}.sidecars`;
  await mkdir(path.join(side, "datasets"), { recursive: true });
  await mkdir(path.join(side, "experiments"), { recursive: true });
  const legacyRow = { id: "row_legacy", input: { name: "legacy secret" }, output: null, source: null, createdAt: at };
  await writeFile(path.join(side, "datasets", "legacy.jsonl"), `${JSON.stringify(legacyRow)}\n`);
  for (const [id, dataset, key] of [["exp_alpha", "alpha", '{"owner":"alice"}'], ["exp_beta", "beta", '{"owner":"bob"}'], ["exp_legacy", "legacy", undefined]] as const) {
    await writeFile(path.join(side, "experiments", `${id}.json`), JSON.stringify(experiment(id, dataset, key)));
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, user: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  const addRow = (user: string, name: string, text = "row") => call("POST", `/studio/v1/datasets/${name}/rows`, user, { input: { text }, output: null });
  const addRows = (user: string, name: string, count = 2) => call("POST", `/studio/v1/datasets/${name}/rows:bulk`, user,
    Array.from({ length: count }, (_, index) => JSON.stringify({ input: { index }, output: null })).join("\n"), { "content-type": "application/x-ndjson" });
  const listed = async (user: string) => (await call("GET", "/studio/v1/datasets", user)).json().datasets.map((item: { name: string }) => item.name).sort() as string[];
  const experiments = async (user: string, query = "") => (await call("GET", `/studio/v1/experiments${query}`, user)).json().experiments.map((item: { id: string }) => item.id).sort() as string[];
  return { call, addRow, addRows, listed, experiments, side };
}

/** A response with the name it concerns replaced, so two answers for different names compare byte for byte. */
const without = (answer: { status: number; text: string }, ...names: string[]) =>
  `${answer.status} ${names.reduce((text, name) => text.split(name).join("<name>"), answer.text)}`;

it("the write that creates a dataset stamps it for its caller, a row or a bulk write alike, and a list shows each scope its own", { timeout: 60_000 }, async () => {
  const f = await fixture();
  expect((await f.addRow("alice", "alpha")).status).toBe(201);
  expect((await f.addRows("bob", "beta")).status).toBe(201);
  expect((await f.addRow("root", "rooted")).status).toBe(201);
  expect(await f.listed("alice")).toEqual(["alpha"]);
  expect(await f.listed("bob")).toEqual(["beta"]);
  // An unscoped caller (handlers configured) lists only the unstamped datasets: the one it made and the one written before stamps.
  expect(await f.listed("root")).toEqual(["legacy", "rooted"]);
  // A dataset an unscoped caller made carries no stamp: no scoped caller sees it.
  expect((await f.call("GET", "/studio/v1/datasets/rooted", "alice")).status).toBe(404);
  expect((await f.call("GET", "/studio/v1/datasets/alpha", "alice")).status).toBe(200);
  expect((await f.call("GET", "/studio/v1/datasets/alpha", "root")).status).toBe(404);
});

it("a filtered creating write whose stamp does not satisfy its filter is refused 403 before anything is written", { timeout: 60_000 }, async () => {
  const f = await fixture();
  for (const user of ["mallory", "nostamp"]) {
    expect([user, (await f.addRow(user, `made-by-${user}`)).status]).toEqual([user, 403]);
    expect([user, (await f.addRows(user, `bulk-by-${user}`)).status]).toEqual([user, 403]);
  }
  expect(await f.listed("root")).toEqual(["legacy"]);
});

it("another scope's dataset and an unstamped one answer exactly as a missing name does, for every operation", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const row = (await f.addRow("alice", "alpha", "kept")).json().row.id as string;
  const operations: Array<[string, (name: string) => Promise<{ status: number; text: string }>]> = [
    ["getDataset", (name) => f.call("GET", `/studio/v1/datasets/${name}`, "bob")],
    ["deleteDataset", (name) => f.call("DELETE", `/studio/v1/datasets/${name}`, "bob")],
    ["updateDatasetRow", (name) => f.call("PATCH", `/studio/v1/datasets/${name}/rows/${row}`, "bob", { input: { text: "taken" } })],
    ["deleteDatasetRow", (name) => f.call("DELETE", `/studio/v1/datasets/${name}/rows/${row}`, "bob")]
  ];
  for (const [operation, send] of operations) {
    const missing = await send("ghost");
    expect([operation, missing.status]).toEqual([operation, 404]);
    for (const other of ["alpha", "legacy"]) expect([operation, other, without(await send(other), other)]).toEqual([operation, other, without(missing, "ghost")]);
  }
  // Nothing of alice's changed, and the unscoped caller still has the one legacy row.
  const alpha = (await f.call("GET", "/studio/v1/datasets/alpha", "alice")).json();
  expect(alpha.rows.map((item: { id: string; input: unknown }) => [item.id, item.input])).toEqual([[row, { text: "kept" }]]);
  expect((await f.call("GET", "/studio/v1/datasets/legacy", "root")).json().rows).toHaveLength(1);
  expect(await f.listed("bob")).toEqual([]);
});

it("two scopes each create the same name and keep independent rows; a create answers the same whether or not the name exists elsewhere", { timeout: 60_000 }, async () => {
  const f = await fixture();
  expect((await f.addRow("alice", "eval-set", "a1")).status).toBe(201);
  // bob writes the name alice holds: a create of his own, byte for byte what a free name answers.
  const taken = await f.addRow("bob", "eval-set", "b1");
  const free = await f.addRow("bob", "eval-free", "b1");
  expect(taken.status).toBe(201);
  const normal = (answer: { status: number; text: string }, name: string) =>
    without(answer, name).replace(/row_[A-Za-z0-9_-]+/g, "<row>").replace(/"createdAt":"[^"]+"/g, '"createdAt":"<t>"');
  expect(normal(taken, "eval-set")).toBe(normal(free, "eval-free"));
  const bulk = (user: string, name: string) => f.addRows(user, name, 2);
  expect(normal(await bulk("carol", "eval-set"), "eval-set")).toBe(normal(await bulk("dave", "eval-other"), "eval-other"));
  expect((await f.call("GET", "/studio/v1/datasets/eval-set", "alice")).json().rows.map((item: { input: unknown }) => item.input)).toEqual([{ text: "a1" }]);
  expect((await f.call("GET", "/studio/v1/datasets/eval-set", "bob")).json().rows).toHaveLength(1);
  expect(await f.listed("alice")).toEqual(["eval-set"]);
  expect(await f.listed("bob")).toEqual(["eval-free", "eval-set"]);
  // Deleting bob's eval-set leaves alice's, and a read of the deleted one is a plain 404.
  expect((await f.call("DELETE", "/studio/v1/datasets/eval-set", "bob")).status).toBe(200);
  expect((await f.call("GET", "/studio/v1/datasets/eval-set", "bob")).status).toBe(404);
  expect((await f.call("GET", "/studio/v1/datasets/eval-set", "alice")).json().rows).toHaveLength(1);
  // An unscoped caller's eval-set is a third dataset.
  expect((await f.addRow("root", "eval-set", "r1")).status).toBe(201);
  expect((await f.call("GET", "/studio/v1/datasets/eval-set", "root")).json().rows).toHaveLength(1);
  expect((await f.call("GET", "/studio/v1/datasets/eval-set", "alice")).json().rows).toHaveLength(1);
});

it("adding rows to an existing covered dataset keeps its stamp, whoever adds", { timeout: 60_000 }, async () => {
  const f = await fixture();
  await f.addRow("alice", "alpha", "first");
  expect((await f.addRow("alice", "alpha", "second")).status).toBe(201);
  expect((await f.addRows("alice", "alpha", 3)).status).toBe(201);
  // An unscoped add (no stamp) writes the unstamped dataset of that name, a different one.
  expect((await f.addRow("root", "alpha", "by root")).status).toBe(201);
  expect((await f.call("GET", "/studio/v1/datasets/alpha", "root")).json().rows).toHaveLength(1);
  expect(await f.listed("alice")).toEqual(["alpha"]);
  expect(await f.listed("bob")).toEqual([]);
  expect((await f.call("GET", "/studio/v1/datasets/alpha", "alice")).json().rows).toHaveLength(5);
  // A scoped caller edits and removes rows of its own dataset.
  const rows = (await f.call("GET", "/studio/v1/datasets/alpha", "alice")).json().rows as Array<{ id: string }>;
  expect((await f.call("PATCH", `/studio/v1/datasets/alpha/rows/${rows[0]!.id}`, "alice", { input: { text: "edited" } })).status).toBe(200);
  expect((await f.call("DELETE", `/studio/v1/datasets/alpha/rows/${rows[1]!.id}`, "alice")).status).toBe(200);
});

it("a deleted dataset leaves nothing behind, and a name made again belongs to whoever made it", { timeout: 60_000 }, async () => {
  const f = await fixture();
  await f.addRow("alice", "alpha");
  expect((await f.call("DELETE", "/studio/v1/datasets/alpha", "alice")).status).toBe(200);
  // Made again by an unscoped caller: no stamp, so alice no longer reaches it.
  await f.addRow("root", "alpha");
  expect((await f.call("GET", "/studio/v1/datasets/alpha", "alice")).status).toBe(404);
  await f.call("DELETE", "/studio/v1/datasets/alpha", "root");
});

it("experiments name only datasets the caller covers: a start, a list and a read all answer as for a missing one", { timeout: 60_000 }, async () => {
  const f = await fixture();
  await f.addRow("alice", "alpha");
  await f.addRow("bob", "beta");
  expect(await f.experiments("alice")).toEqual(["exp_alpha"]);
  expect(await f.experiments("bob")).toEqual(["exp_beta"]);
  expect(await f.experiments("root")).toEqual(["exp_legacy"]);
  // A filter naming another scope's dataset finds nothing, exactly as a dataset that is not there.
  expect(await f.experiments("alice", "?dataset=beta")).toEqual([]);
  expect(await f.experiments("alice", "?dataset=legacy")).toEqual([]);
  expect(await f.experiments("alice", "?dataset=alpha")).toEqual(["exp_alpha"]);
  const missing = await f.call("GET", "/studio/v1/experiments/ghost", "alice");
  expect(missing.status).toBe(404);
  for (const id of ["exp_beta", "exp_legacy"]) expect(without(await f.call("GET", `/studio/v1/experiments/${id}`, "alice"), id)).toBe(without(missing, "ghost"));
  expect((await f.call("GET", "/studio/v1/experiments/exp_alpha", "alice")).status).toBe(200);
  expect((await f.call("GET", "/studio/v1/experiments/exp_legacy", "root")).status).toBe(200);
  expect((await f.call("GET", "/studio/v1/experiments/exp_beta", "root")).status).toBe(404);
  // A start on a dataset the caller does not cover is a start on a missing one.
  const start = (user: string, dataset: string) => f.call("POST", "/studio/v1/experiments", user, { dataset, entry: "greet" });
  const none = await start("alice", "ghost");
  expect(none.status).toBe(404);
  for (const other of ["beta", "legacy"]) expect(without(await start("alice", other), other)).toBe(without(none, "ghost"));
  expect(await f.experiments("root")).toEqual(["exp_legacy"]);
});

it("an experiment started by a scoped caller on its eval-set uses its own rows, not the other scope's", { timeout: 90_000 }, async () => {
  const f = await fixture();
  await f.addRow("alice", "eval-set", "a1");
  await f.addRows("bob", "eval-set", 3);
  const start = (user: string) => f.call("POST", "/studio/v1/experiments", user, { dataset: "eval-set", entry: "greet" });
  const mine = await start("alice");
  const theirs = await start("bob");
  expect([mine.status, theirs.status]).toEqual([202, 202]);
  expect([mine.json().total, theirs.json().total]).toEqual([1, 3]);
  const rowIds = async (user: string) => (await f.call("GET", "/studio/v1/datasets/eval-set", user)).json().rows.map((item: { id: string }) => item.id).sort() as string[];
  const used = (answer: { json: () => any }) => (answer.json().results as Array<{ rowId: string }>).map((item) => item.rowId).sort();
  expect(used(mine)).toEqual(await rowIds("alice"));
  expect(used(theirs)).toEqual(await rowIds("bob"));
  // Each sees only its own experiment; the other's id answers as a missing one.
  expect(await f.experiments("alice")).toEqual(["exp_alpha", mine.json().id].sort());
  expect(await f.experiments("bob")).toEqual(["exp_beta", theirs.json().id].sort());
  expect((await f.call("GET", `/studio/v1/experiments/${theirs.json().id}`, "alice")).status).toBe(404);
});
