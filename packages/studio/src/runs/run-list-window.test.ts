import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseStudioRunAnalytics, studioAuthorization, type StudioRunListPage } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const since = "2026-03-02T01:00:00.0000+01:00", until = "2026-03-02T00:00:01.000Z";
const workflow = { id: "echo", name: "Echo", nodes: [], edges: [] };
const rows = [
  ["too-early", "2026-03-01T23:59:59.999Z", "echo", "succeeded"],
  ["at-start", "2026-03-02T00:00:00.000Z", "echo", "succeeded"],
  ["no-entry", "2026-03-02T00:00:00.100Z", null, "succeeded"],
  ["empty-entry", "2026-03-02T00:00:00.200Z", "", "succeeded"],
  ["other-entry", "2026-03-02T00:00:00.300Z", "other", "succeeded"],
  ["before-end", "2026-03-02T00:00:00.999Z", "echo", "failed"],
  ["at-end", until, "echo", "succeeded"],
  ["invalid-calendar", "2026-02-30T00:00:00.500Z", "echo", "succeeded"]
] as const;
const models: Readonly<Record<string, readonly string[]>> = {
  "too-early": ["model-a"], "at-start": ["model-a", "model/b"], "empty-entry": ["", "(unnamed)"],
  "other-entry": ["model-a"], "before-end": ["model-a"], "at-end": ["model-a"]
};
const close: Array<() => unknown | Promise<unknown>> = [];
let store: StudioDevStore;
let get: (suffix: string) => Promise<Response>;
const ids = (page: StudioRunListPage) => page.runs.map(({ id }) => id);
async function page(query: Record<string, string>): Promise<StudioRunListPage> {
  const response = await get(`/runs?${new URLSearchParams(query)}`);
  expect(response.status).toBe(200);
  return await response.json() as StudioRunListPage;
}

beforeAll(async () => {
  const scratch = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "run-list-window-"));
  close.push(() => rm(dir, { recursive: true, force: true }));
  store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), clock: () => new Date(until) });
  close.push(() => store.close());
  store.threads.create({ id: "thread-a", entryId: "echo", name: "Echo", metadata: {}, createdAt: rows[0][1], updatedAt: rows[0][1] });
  for (const [id, createdAt, entryId, status] of rows) {
    if (entryId !== null) store.threads.link({ runId: id, threadId: entryId === "echo" ? "thread-a" : null, entryId, createdAt });
    store.index.start({ id, workflowId: workflow.id, traceId: id, executionId: id, createdAt, startedAt: createdAt,
      workflow, input: { input: {} }, steps: [], checkpoints: [], status }, undefined);
    store.events.catchUp(id, (models[id] ?? []).map((model, i) => ({
      kind: "studio.model.called", timestamp: createdAt, workflowRunId: id, nodeId: "step",
      metadata: { modelCall: { callId: `${id}-${i}`, model, turn: i, startedAt: createdAt, durationMs: 0,
        usage: null, costUsd: null, toolCalls: [], content: null } }
    })));
  }
  const server = await startStudioServer({ project: { name: "run-list-window", root: dir, source: "manifest", secretValues: [], entries: [] }, devStore: store });
  close.push(() => server.close());
  get = (suffix) => fetch(`${server.url}/studio/v1${suffix}`, { headers: { authorization: studioAuthorization(server.token) } });
  expect((await page({})).total).toBe(rows.length);
});
afterAll(async () => { for (const finish of close.reverse()) await finish(); });
afterEach(() => { vi.restoreAllMocks(); });

it("includes the lower bound and excludes the upper bound before counting and paging", async () => {
  const first = await page({ since, until, entry: "echo", limit: "1" });
  expect(first).toMatchObject({ total: 2, nextOffset: 1 });
  expect(ids(first)).toEqual(["before-end"]);
  const last = await page({ since, until, entry: "echo", limit: "1", offset: "1" });
  expect(last).toMatchObject({ total: 2, nextOffset: null });
  expect(ids(last)).toEqual(["at-start"]);
  expect(await page({ since, until, entry: "echo", offset: "2" })).toEqual({ runs: [], total: 2, nextOffset: null });
});

it("accepts either window bound on its own", async () => {
  expect(ids(await page({ since, entry: "echo" }))).toEqual(["at-end", "before-end", "at-start"]);
  expect(ids(await page({ until, entry: "echo" }))).toEqual(["before-end", "at-start", "too-early"]);
});

it("uses (none) for runs without an entry and gives unknown entries an empty page", async () => {
  expect(ids(await page({ entry: "(none)" }))).toEqual(["empty-entry", "no-entry"]);
  expect(await page({ entry: "x".repeat(256) })).toEqual({ runs: [], total: 0, nextOffset: null });
});

it("lists the same window and entry group that analytics counts", async () => {
  const listed = await page({ since, until, entry: "echo" });
  expect(ids(listed)).toEqual(["before-end", "at-start"]);
  const response = await get(`/runs/analytics?${new URLSearchParams({ since, until, by: "entry" })}`);
  expect(response.status).toBe(200);
  const analytics = parseStudioRunAnalytics(await response.json());
  expect(analytics).toMatchObject({ truncated: false, total: { runs: 5 } });
  expect(analytics.buckets.flatMap(({ groups }) => groups).find(({ key }) => key === "echo")).toMatchObject({
    runs: listed.total, statuses: Object.fromEntries(listed.runs.map(({ status }) => [status, 1]))
  });
});

it("matches every model used by a run before counting and paging", async () => {
  const query = { since, until, entry: "echo", model: "model-a", limit: "1" };
  const first = await page(query);
  expect(first).toMatchObject({ total: 2, nextOffset: 1 });
  expect(ids(first)).toEqual(["before-end"]);
  const last = await page({ ...query, offset: "1" });
  expect(last).toMatchObject({ total: 2, nextOffset: null });
  expect(ids(last)).toEqual(["at-start"]);
  expect(ids(await page({ ...query, model: "model/b" }))).toEqual(["at-start"]);
});

it("uses analytics model labels for unnamed shares, missing shares and missing totals", async () => {
  const index = store.runStore.index, lookup = index.get.bind(index);
  vi.spyOn(index, "get").mockImplementation(id => id === "no-entry" ? Promise.resolve(undefined) : lookup(id));
  const unnamed = await page({ since, until, model: "(unnamed)" });
  expect(unnamed.total).toBe(1);
  expect(ids(unnamed)).toEqual(["empty-entry"]);
  expect(ids(await page({ model: "(none)" }))).toEqual(["invalid-calendar"]);
  expect(ids(await page({ model: "(unknown)" }))).toEqual(["no-entry"]);
  expect(await page({ model: "x".repeat(256) })).toEqual({ runs: [], total: 0, nextOffset: null });
});

it("reads totals only for a model filter and only after the cheaper filters", async () => {
  const reads = vi.spyOn(store.runStore.events, "list");
  const query = { since, until, entry: "echo", status: "succeeded" };
  // Offset past the single matching row avoids per-row runRecord reads while still proving the list does not read totals without a model filter.
  expect((await page({ ...query, offset: "1" })).total).toBe(1);
  expect(reads).not.toHaveBeenCalled();
  expect(ids(await page({ ...query, model: "model-a" }))).toEqual(["at-start"]);
  expect(new Set(reads.mock.calls.map(([id]) => id))).toEqual(new Set(["at-start"]));
});

it.each([
  ["since", { since: "" }], ["until", { until: "2026-03-02T00:00:00" }],
  ["since", { since: "2026-02-30T00:00:00Z" }], ["until", { until: "2026-03-02T24:00:00Z" }],
  ["since", { since: "2026-03-02T00:00:00.123400Z" }],
  ["since", { since, until: "2026-03-02T00:00:00Z" }], ["since", { since: until, until: since }],
  ["entry", { entry: "" }], ["entry", { entry: "x".repeat(257) }]
] as const)("rejects invalid %s with a field error (%j)", async (field, query) => {
  const response = await get(`/runs?${new URLSearchParams(query)}`);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field } } });
});

it("names the window, entry and model filters in the all-runs list's parameter help", async () => {
  const response = await get("/runs?no-such-filter=x");
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: {
    code: "invalid_request", message: expect.stringContaining("feedbackKey, feedbackValue, project, since, until, entry, model"),
    details: { field: "no-such-filter" }
  } });
});

it.each(["model=", "model=model-a&model=model-b", `model=${"x".repeat(257)}`])("rejects invalid model values (%s)", async query => {
  const response = await get(`/runs?${query}`);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: {
    code: "invalid_request", message: "model must be one non-empty model label of at most 256 characters", details: { field: "model" }
  } });
});

it("rejects model on a thread's run list", async () => {
  const response = await get("/threads/thread-a/runs?model=model-a");
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field: "model" } } });
});

it.each(Object.entries({ since, until, entry: "echo" }))("rejects repeated %s and restricts it to the all-runs list", async (field, value) => {
  const params = new URLSearchParams([[field, value]]);
  const thread = await get(`/threads/thread-a/runs?${params}`);
  params.append(field, value);
  const all = await get(`/runs?${params}`);
  for (const response of [thread, all]) {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field } } });
  }
});
