// listThreads `values` and `extract` and countThreads `values` (LangGraph threads.search values= and extract=) on a real
// server: a deterministic input -> output workflow (no model), so each thread's state values are what its run was given.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { StudioClient, withStudioToken, type JsonObject } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import * as runViews from "./run-views.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

function echoEntry(): StudioProjectEntry {
  const definition = defineWorkflow({ id: "echo", name: "Echo", steps: [inputStep("input"), outputStep("final")], edges: [workflowEdge("input", "final")] });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  return {
    id: "echo", kind: "workflow", label: "Echo", source: { module: "./entries/echo.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app: app as never, definition: definition as never } }
  };
}

type Listed = { threads: Array<Record<string, unknown>>; total: number; nextOffset: number | null; error?: { code: string; details?: Record<string, unknown> } };

async function fixture() {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "thread-values-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const server = await startStudioServer({ devStore: store, project: { root: dir, name: "thread-values", source: "manifest", entries: [echoEntry()], secretValues: [] } });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const list = async (params: Record<string, string>) => {
    const response = await fetch(`${server.url}/studio/v1/threads?${new URLSearchParams(params)}`, withStudioToken(server.token, {}));
    return { status: response.status, body: await response.json() as Listed };
  };
  const count = async (body: unknown) => {
    const response = await fetch(`${server.url}/studio/v1/threads/count`, withStudioToken(server.token, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    }));
    return { status: response.status, body: await response.json() as { count?: number; error?: { code: string; details?: Record<string, unknown> } } };
  };
  /** A thread named `id` whose one run was given `input`; the input is its state's `input` value. */
  const threadWith = async (id: string, input: JsonObject, metadata: JsonObject = {}) => {
    await client.createThread({ threadId: id, entryId: "echo", name: id, metadata });
    const run = await client.runOnThread(id, { input });
    expect(run.status).toBe("succeeded");
  };
  return { store, client, list, count, threadWith, server };
}

const idsOf = (listed: Listed) => listed.threads.map(thread => thread.id);
const json = (value: unknown) => JSON.stringify(value);
const sorted = { sort: "name", order: "asc" };

it("values keeps only threads whose state holds every given top-level key with an equal value; total counts after it", async () => {
  const { list, threadWith, client } = await fixture();
  await threadWith("t1", { topic: "billing", items: ["a", "b"] });
  await threadWith("t2", { topic: "shipping", items: ["c"] });
  await threadWith("t3", { topic: "billing", items: ["a", "b"] });
  await client.createThread({ threadId: "t4-empty", entryId: "echo", name: "t4-empty" });
  const billing = { input: { topic: "billing", items: ["a", "b"] } };
  const matched = await list({ values: json(billing), ...sorted });
  expect(matched.status).toBe(200);
  expect(idsOf(matched.body)).toEqual(["t1", "t3"]);
  expect(matched.body).toMatchObject({ total: 2, nextOffset: null });
  // Paging runs over the matching set.
  const page = await list({ values: json(billing), ...sorted, limit: "1" });
  expect(idsOf(page.body)).toEqual(["t1"]);
  expect(page.body).toMatchObject({ total: 2, nextOffset: 1 });
  expect(idsOf((await list({ values: json(billing), ...sorted, limit: "1", offset: "1" })).body)).toEqual(["t3"]);
  // A value equal in a different key order still matches (canonical JSON); a partial object is contained, a different value is not.
  expect(idsOf((await list({ values: json({ input: { items: ["a", "b"], topic: "billing" } }), ...sorted })).body)).toEqual(["t1", "t3"]);
  expect(idsOf((await list({ values: json({ input: { topic: "billing" } }), ...sorted })).body)).toEqual(["t1", "t3"]);
  expect((await list({ values: json({ input: { topic: "other" } }) })).body).toEqual({ threads: [], total: 0, nextOffset: null });
  // A key no thread's state has, and a thread with no runs (its values are {}).
  expect((await list({ values: json({ missing: 1 }) })).body.total).toBe(0);
  expect((await list({ values: json({}), ...sorted })).body.total).toBe(4);
  // values combines with every other filter.
  expect(idsOf((await list({ values: json(billing), ids: "t2,t3" })).body)).toEqual(["t3"]);
  expect(idsOf((await list({ values: json(billing), search: "t1" })).body)).toEqual(["t1"]);
});

it("countThreads takes values and counts exactly the list's total", async () => {
  const { list, count, threadWith } = await fixture();
  await threadWith("t1", { topic: "billing" }, { team: "red" });
  await threadWith("t2", { topic: "billing" }, { team: "blue" });
  await threadWith("t3", { topic: "shipping" }, { team: "red" });
  for (const [body, params] of [
    [{ values: { input: { topic: "billing" } } }, { values: json({ input: { topic: "billing" } }) }],
    [{ values: { input: { topic: "billing" } }, metadata: { team: "red" } }, { values: json({ input: { topic: "billing" } }), metadata: json({ team: "red" }) }],
    [{ values: { input: { topic: "none" } } }, { values: json({ input: { topic: "none" } }) }],
    [{ values: { input: { topic: "billing" } }, ids: ["t2", "t3"] }, { values: json({ input: { topic: "billing" } }), ids: "t2,t3" }]
  ] as const) {
    const counted = await count(body);
    expect(counted.status, json(body)).toBe(200);
    expect(counted.body.count, json(body)).toBe((await list(params)).body.total);
  }
  expect((await count({ values: { input: { topic: "billing" } } })).body).toEqual({ count: 2 });
  for (const [body, field] of [[{ values: [] }, "values"], [{ values: "x" }, "values"], [{ extract: { t: "input.topic" } }, "extract"]] as const) {
    const refused = await count(body);
    expect(refused.status, json(body)).toBe(400);
    expect(refused.body.error, json(body)).toMatchObject({ code: "invalid_request", details: { field } });
  }
});

it("extract adds extracted to each listed thread: object keys, array indexes, and null for a missing path", async () => {
  const { list, threadWith, client } = await fixture();
  await threadWith("t1", { topic: "billing", items: ["a", "b"] });
  await threadWith("t2", { topic: "shipping", items: [] });
  await client.createThread({ threadId: "t3-empty", entryId: "echo", name: "t3-empty" });
  const extract = { topic: "input.topic", second: "input.items.1", out: "nodes.final.topic", none: "input.nope", deep: "input.topic.length", step: "steps.0.nodeId" };
  const listed = await list({ extract: json(extract), ...sorted });
  expect(listed.status).toBe(200);
  expect(listed.body.threads.map(thread => [thread.id, thread.extracted])).toEqual([
    ["t1", { topic: "billing", second: "b", out: "billing", none: null, deep: null, step: "input" }],
    ["t2", { topic: "shipping", second: null, out: "shipping", none: null, deep: null, step: "input" }],
    ["t3-empty", { topic: null, second: null, out: null, none: null, deep: null, step: null }]
  ]);
  // Every other field is still there, and total and paging are unchanged.
  expect(listed.body.threads[0]).toMatchObject({ id: "t1", name: "t1", status: "idle", runCount: 1 });
  expect(listed.body).toMatchObject({ total: 3, nextOffset: null });
  // A whole object or list can be extracted.
  expect((await list({ extract: json({ items: "input.items", input: "input" }), ids: "t1" })).body.threads[0]!.extracted)
    .toEqual({ items: ["a", "b"], input: { topic: "billing", items: ["a", "b"] } });
  // Without extract, no thread carries extracted.
  expect((await list({})).body.threads.every(thread => !Object.hasOwn(thread, "extracted"))).toBe(true);
});

it("extract with values, paging and select: select applies after extract and keeps id", async () => {
  const { list, threadWith } = await fixture();
  await threadWith("t1", { topic: "billing" });
  await threadWith("t2", { topic: "shipping" });
  await threadWith("t3", { topic: "billing" });
  const both = await list({ values: json({ input: { topic: "billing" } }), extract: json({ topic: "input.topic" }), ...sorted, limit: "1", offset: "1" });
  expect(both.body).toEqual({ threads: [expect.objectContaining({ id: "t3", extracted: { topic: "billing" } })], total: 2, nextOffset: null });
  const projected = await list({ extract: json({ topic: "input.topic" }), select: "extracted", ...sorted });
  expect(projected.body.threads).toEqual([
    { id: "t1", extracted: { topic: "billing" } }, { id: "t2", extracted: { topic: "shipping" } }, { id: "t3", extracted: { topic: "billing" } }
  ]);
  // A select without extracted drops it.
  expect((await list({ extract: json({ topic: "input.topic" }), select: "name", ids: "t1" })).body.threads).toEqual([{ id: "t1", name: "t1" }]);
});

it("refuses bad values and extract with 400 naming the parameter", async () => {
  const { list } = await fixture();
  for (const [params, parameter] of [
    [{ values: "{" }, "values"], [{ values: "[]" }, "values"], [{ values: "\"text\"" }, "values"],
    [{ extract: "{" }, "extract"], [{ extract: json({}) }, "extract"], [{ extract: json({ a: 1 }) }, "extract"],
    [{ extract: json({ "a b": "x" }) }, "extract"], [{ extract: json({ a: "x..y" }) }, "extract"],
    [{ extract: json(Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`a${index}`, "x"]))) }, "extract"]
  ] as const) {
    const refused = await list(params);
    expect(refused.status, json(params)).toBe(400);
    expect(refused.body.error, json(params)).toMatchObject({ code: "invalid_request", details: { parameter, field: parameter } });
  }
});

it("answers values over exactly 1000 candidate threads and refuses 1001 with values_scan_too_large; narrower filters bring it under", async () => {
  const { store, list, count, threadWith } = await fixture();
  await threadWith("wanted", { topic: "billing" }, { batch: "small" });
  // 999 more threads without runs (values {}), seeded straight into the store: 1000 candidates, the most values reads.
  const bulk = (index: number) =>
    store.threads.create({ id: `bulk-${index}`, entryId: null, name: `bulk ${index}`, metadata: { batch: "bulk" }, createdAt: at(1), updatedAt: at(1) });
  for (let index = 0; index < 999; index += 1) bulk(index);
  const values = json({ input: { topic: "billing" } });
  const atLimit = await list({ values });
  expect(atLimit.status).toBe(200);
  expect(idsOf(atLimit.body)).toEqual(["wanted"]);
  expect((await count({ values: { input: { topic: "billing" } } })).body).toEqual({ count: 1 });
  // One more candidate is over the limit.
  bulk(999);
  const refused = await list({ values });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toMatchObject({ code: "values_scan_too_large", details: { parameter: "values", field: "values", limit: 1000 } });
  const counted = await count({ values: { input: { topic: "billing" } } });
  expect(counted.status).toBe(400);
  expect(counted.body.error).toMatchObject({ code: "values_scan_too_large" });
  // A cheaper filter that leaves 1000 or fewer candidates is answered exactly.
  const narrowed = await list({ values, metadata: json({ batch: "small" }) });
  expect(narrowed.status).toBe(200);
  expect(idsOf(narrowed.body)).toEqual(["wanted"]);
  expect((await list({ values, ids: "wanted,bulk-1" })).body.total).toBe(1);
  // extract alone reads only the page's state, so it has no such limit: one read for a page of one.
  const reads = vi.spyOn(runViews, "readRunView");
  expect((await list({ extract: json({ topic: "input.topic" }), limit: "1", sort: "name", order: "desc" })).body.threads[0]!.extracted).toEqual({ topic: "billing" });
  expect(reads).toHaveBeenCalledTimes(1);
}, 60_000);

it("a thread linked to a run with no records is read as values {}: values skips it, count agrees and extract gives null", async () => {
  const { list, count, threadWith, client, store, server } = await fixture();
  await threadWith("t1", { topic: "a" });
  await client.createThread({ threadId: "t2-ghost", entryId: "echo", name: "t2-ghost" });
  store.threads.link({ runId: "ghost-run", threadId: "t2-ghost", entryId: "echo", createdAt: at(5) });
  // A thread with a readable older run and a ghost newest run reads the older run's state.
  await threadWith("t3", { topic: "a" });
  store.threads.link({ runId: "ghost-run-2", threadId: "t3", entryId: "echo", createdAt: at(6) });
  const plain = await list(sorted);
  expect(plain.status).toBe(200);
  const matched = await list({ values: json({ input: { topic: "a" } }), ...sorted });
  expect(matched.status).toBe(200);
  expect(idsOf(matched.body)).toEqual(["t1", "t3"]);
  expect((await count({ values: { input: { topic: "a" } } })).body).toEqual({ count: 2 });
  const extracted = await list({ extract: json({ t: "input.topic" }), ...sorted });
  expect(extracted.status).toBe(200);
  expect(extracted.body.threads.map(thread => [thread.id, thread.extracted])).toEqual([
    ["t1", { t: "a" }], ["t2-ghost", { t: null }], ["t3", { t: "a" }]
  ]);
  // The thread's own state read still names the run it cannot read.
  const own = await fetch(`${server.url}/studio/v1/threads/t2-ghost/state`, withStudioToken(server.token, {}));
  expect(own.status).toBe(404);
});

it("extract reads no state when select leaves out extracted", async () => {
  const { list, threadWith } = await fixture();
  await threadWith("t1", { topic: "a" });
  await threadWith("t2", { topic: "b" });
  const reads = vi.spyOn(runViews, "readRunView");
  const named = await list({ extract: json({ t: "input.topic" }), select: "name", ...sorted });
  expect(named.status).toBe(200);
  expect(named.body.threads).toEqual([{ id: "t1", name: "t1" }, { id: "t2", name: "t2" }]);
  expect(reads).not.toHaveBeenCalled();
  const kept = await list({ extract: json({ t: "input.topic" }), select: "extracted", ...sorted });
  expect(kept.body.threads).toEqual([{ id: "t1", extracted: { t: "a" } }, { id: "t2", extracted: { t: "b" } }]);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("listThreads values and extract read the same state GET /state reports, for a thread with several readable runs (a newest run without records is not this case)", async () => {
  const { list, threadWith, client } = await fixture();
  await threadWith("parity", { topic: "first" });
  await client.runOnThread("parity", { input: { topic: "second" } });
  const reported = await client.threadState("parity");
  expect(reported.state?.values).toMatchObject({ input: { topic: "second" } });
  const listed = await list({ values: json(reported.state!.values), extract: json({ topic: "input.topic" }) });
  expect(idsOf(listed.body)).toEqual(["parity"]);
  expect(listed.body.threads[0]!.extracted).toEqual({ topic: "second" });
});
