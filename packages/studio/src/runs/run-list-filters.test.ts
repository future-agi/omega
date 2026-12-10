// Deterministic workflows through the real HTTP server and SQLite store; no provider calls.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, type StudioRunListPage } from "@omega/studio-protocol";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
  edges: [{ id: "e", source: "input", target: "final" }]
};
const parking: AgentWorkflow = {
  id: "parking", name: "Parking", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "wait", kind: "wait", config: { resumeKey: "answer" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "wait" }, { id: "b", source: "wait", target: "final" }]
};
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterAll(async () => { for (const close of cleanups.reverse()) await close(); });
let get: (pathname: string) => Promise<Response>;
let threadPath: string;
let successes: string[];
let client: StudioClient;
let serveGet: (pathname: string, owner: string) => Promise<Response>;
let aliceTrace: string;
const ids = (page: StudioRunListPage) => page.runs.map(run => run.id);
const page = async (pathname: string) => {
  const response = await get(pathname);
  expect(response.status).toBe(200);
  return await response.json() as StudioRunListPage;
};
beforeAll(async () => {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "run-list-filters-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const entries = [echo, parking].map(workflow => ({
    id: workflow.id, kind: "workflow", label: workflow.name, source: { module: `./${workflow.id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: {} } }
  }));
  const server = await startStudioServer({ project: { name: "run-list-filters", root: dir, source: "manifest", secretValues: [], entries }, devStore });
  cleanups.push(() => server.close());
  client = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
  get = pathname => decidedFetch(server.url + pathname, { headers: { authorization: `Bearer ${server.token}` }, signal: AbortSignal.timeout(10_000) });
  const thread = await client.createThread({ entryId: "echo" });
  threadPath = `/studio/v1/threads/${thread.id}/runs`;
  successes = [];
  for (let i = 0; i < 3; i++) successes.unshift((await client.runOnThread(thread.id, { input: i })).id);
  const cancelled = await client.runOnThread(thread.id, { input: 3, breakpoints: { before: ["final"] } });
  expect((await client.cancel(cancelled.id)).status).toBe("cancelled");
  expect((await client.run({ entry: "echo", input: 4, breakpoints: { before: ["final"] } })).status).toBe("paused");
  expect((await client.run({ entry: "parking", input: 5 })).status).toBe("waiting");
  // A serve-mode server whose lists are scoped by the front's authorization decision.
  const serveStore = await StudioDevStore.open({ location: path.join(dir, "serve.sqlite") });
  cleanups.push(() => serveStore.close());
  const serve = await startStudioServer({ project: { name: "run-list-scope", root: dir, source: "manifest", secretValues: [], entries }, devStore: serveStore, identity: { mode: "serve" } });
  cleanups.push(() => serve.close());
  const serveCall = (method: string, pathname: string, headers: Record<string, string>, body?: unknown) => decidedFetch(serve.url + pathname, {
    method, headers: { authorization: `Bearer ${serve.token}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000)
  });
  serveGet = (pathname, owner) => serveCall("GET", pathname, { "x-omega-thread-scope": JSON.stringify({ owner }) });
  const aliceThread = await (await serveCall("POST", "/studio/v1/threads", { "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) }, { entryId: "echo" })).json() as { id: string };
  const aliceRun = await (await serveCall("POST", `/studio/v1/threads/${aliceThread.id}/runs`, {}, { input: 0 })).json() as { id: string; traceId: string };
  expect(aliceRun.traceId).not.toBe("");
  aliceTrace = aliceRun.traceId;
}, 30_000);

it("keeps the unparameterized list complete and newest first, with paging metadata", async () => {
  const all = await page("/studio/v1/runs");
  expect(all).toMatchObject({ total: 6, nextOffset: null });
  expect(all.runs.map(run => run.status)).toEqual(["waiting", "paused", "cancelled", "succeeded", "succeeded", "succeeded"]);
  expect(ids(all).slice(3)).toEqual(successes);
});

it("filters reported statuses before paging, preserving order on both lists", async () => {
  for (const pathname of ["/studio/v1/runs", threadPath]) {
    const first = await page(`${pathname}?status=succeeded&limit=2`);
    expect(first).toMatchObject({ total: 3, nextOffset: 2 });
    expect(ids(first)).toEqual(successes.slice(0, 2));
    const last = await page(`${pathname}?status=succeeded&limit=2&offset=2`);
    expect(last).toMatchObject({ total: 3, nextOffset: null });
    expect(ids(last)).toEqual(successes.slice(2));
    expect(await page(`${pathname}?status=succeeded&offset=1`)).toMatchObject({ total: 3, nextOffset: null });
    expect(ids(await page(`${pathname}?status=succeeded&offset=1`))).toEqual(successes.slice(1));
    expect(await page(`${pathname}?status=succeeded&limit=1000&offset=3`)).toEqual({ runs: [], total: 3, nextOffset: null });
    expect(await page(`${pathname}?offset=999`)).toMatchObject({ runs: [], nextOffset: null });
    const all = await page(pathname);
    const combined = await page(`${pathname}?status=cancelled,succeeded&limit=1&offset=1`);
    expect(combined).toMatchObject({ total: 4, nextOffset: 2 });
    expect(ids(combined)).toEqual(all.runs.filter(run => ["cancelled", "succeeded"].includes(run.status)).slice(1, 2).map(run => run.id));
    expect(ids(await page(`${pathname}?limit=1&offset=1`))).toEqual(ids(all).slice(1, 2));
  }
});

it.each(["running", "succeeded", "failed", "waiting", "paused", "interrupted", "cancelled", "queued"])("accepts reported status %s", async status => {
  for (const pathname of ["/studio/v1/runs", threadPath]) {
    const expected = (await page(pathname)).runs.filter(run => run.status === status);
    expect(await page(`${pathname}?status=${status}`)).toEqual({ runs: expected, total: expected.length, nextOffset: null });
  }
});

it.each([
  ["status", ""], ["status", "bogus"], ["status", "all"], ["status", "succeeded,bogus"], ["status", "succeeded,"], ["status", "Succeeded"],
  ["limit", "0"], ["limit", "1001"], ["limit", "-1"], ["limit", "1.5"], ["limit", ""], ["limit", "1e2"], ["limit", " 2"], ["limit", "abc"],
  ["offset", "-1"], ["offset", "1.5"], ["offset", ""], ["offset", "NaN"], ["offset", "1e2"], ["offset", "9007199254740992"],
  ["unknown", "1"]
])("rejects %s=%s with a field-specific invalid_request on both lists", async (field, value) => {
  for (const pathname of ["/studio/v1/runs", threadPath]) {
    const response = await get(`${pathname}?${new URLSearchParams({ [field]: value })}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field } } });
  }
});

it("finds the one run that owns a trace id, with paging metadata", async () => {
  const all = await page("/studio/v1/runs");
  for (const run of all.runs.filter(item => item.status !== "queued")) {
    const { traceId } = await client.getRun(run.id);
    expect(traceId).not.toBe("");
    expect(await page(`/studio/v1/runs?${new URLSearchParams({ traceId })}`)).toEqual({ runs: [run], total: 1, nextOffset: null });
    expect(await client.listRuns({ traceId })).toEqual({ runs: [run], total: 1, nextOffset: null });
  }
  const run = all.runs.find(item => item.status === "succeeded")!;
  const { traceId } = await client.getRun(run.id);
  expect(await page(`/studio/v1/runs?traceId=${traceId}&status=succeeded&limit=1`)).toEqual({ runs: [run], total: 1, nextOffset: null });
  expect(await client.listRuns({ traceId, status: "succeeded", limit: 1, offset: 0 })).toEqual({ runs: [run], total: 1, nextOffset: null });
  expect(await page(`/studio/v1/runs?traceId=${traceId}&offset=1`)).toEqual({ runs: [], total: 1, nextOffset: null });
});

it("returns an empty page for an unknown trace id or one whose run has another status", async () => {
  expect(await page("/studio/v1/runs?traceId=no-such-trace")).toEqual({ runs: [], total: 0, nextOffset: null });
  const run = (await page("/studio/v1/runs?status=succeeded&limit=1")).runs[0]!;
  const { traceId } = await client.getRun(run.id);
  expect(await page(`/studio/v1/runs?traceId=${traceId}&status=failed,cancelled`)).toEqual({ runs: [], total: 0, nextOffset: null });
  expect(await client.listRuns()).toEqual(await page("/studio/v1/runs"));
});

it.each([["an empty", ""], ["a 257-character", "x".repeat(257)]])("rejects %s traceId with a field-specific invalid_request", async (_name, value) => {
  const response = await get(`/studio/v1/runs?${new URLSearchParams({ traceId: value })}`);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field: "traceId" } } });
});

it("keeps traceId off a thread's run list", async () => {
  const response = await get(`${threadPath}?traceId=anything`);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field: "traceId" } } });
});

it("never returns a run outside the caller's authorization scope by its trace id", async () => {
  const query = `/studio/v1/runs?${new URLSearchParams({ traceId: aliceTrace })}`;
  const alice = await serveGet(query, "alice");
  expect(alice.status).toBe(200);
  expect(await alice.json()).toMatchObject({ total: 1, nextOffset: null });
  const bob = await serveGet(query, "bob");
  expect(bob.status).toBe(200);
  expect(await bob.json()).toEqual({ runs: [], total: 0, nextOffset: null });
  expect(await (await serveGet("/studio/v1/runs", "bob")).json()).toEqual({ runs: [], total: 0, nextOffset: null });
});

it("gives every list item the trace id its run view reports, on the run list and a thread's run list", async () => {
  const all = await page("/studio/v1/runs");
  const thread = await page(threadPath);
  expect(thread.runs.length).toBeGreaterThan(0);
  for (const run of [...all.runs, ...thread.runs]) {
    const view = await client.getRun(run.id);
    expect(Object.hasOwn(run, "traceId")).toBe(true);
    expect(run.traceId).toBe(view.traceId);
  }
  expect(new Set(all.runs.map(run => run.traceId)).size).toBe(all.runs.length);
  expect(await client.listRuns()).toEqual(all);
});

it("echoes the queried trace id on the rows a traceId filter returns", async () => {
  for (const run of (await page("/studio/v1/runs")).runs.filter(item => item.status !== "queued")) {
    const { traceId } = await client.getRun(run.id);
    const found = await page(`/studio/v1/runs?${new URLSearchParams({ traceId })}`);
    expect(found.runs.map(item => item.traceId)).toEqual([traceId]);
    expect((await client.listRuns({ traceId })).runs.map(item => item.traceId)).toEqual([traceId]);
  }
  const alice = await serveGet(`/studio/v1/runs?${new URLSearchParams({ traceId: aliceTrace })}`, "alice");
  expect(((await alice.json()) as StudioRunListPage).runs.map(item => item.traceId)).toEqual([aliceTrace]);
});
