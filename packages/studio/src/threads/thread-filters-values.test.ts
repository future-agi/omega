// Thread search and count `values` as containment (#9045b r2 item 3, droppable with its feat commit) on real Studio HTTP routes
// over a SQLite dev store; deterministic workflow, no model call.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, studioAuthorization, type JsonObject, type StudioHistoryPage } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import * as runViews from "./run-views.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-thread-filters-train-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const entry = { id: "echo", kind: "workflow", label: "echo", source: { module: "./echo.ts", export: "workflow" },
    body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo, runnerOptions: {} } } };
  const project: StudioProject = { name: "thread-filters-train", root: dir, source: "manifest", secretValues: [], entries: [entry] };
  const server = await startStudioServer({ project, devStore, identity: { mode: "serve" } });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
  const call = async (method: string, pathAndQuery: string, body?: unknown, scope?: Record<string, string>) => {
    const response = await decidedFetch(`${server.url}${pathAndQuery}`, {
      method, headers: { authorization: studioAuthorization(server.token), ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(scope === undefined ? {} : { "x-omega-thread-scope": JSON.stringify(scope) }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { client, devStore, call };
}
const enc = encodeURIComponent;
const json = (value: unknown) => JSON.stringify(value);

describe("thread search and count `values` as containment", () => {
  async function seeded() {
    const world = await start();
    const make = async (id: string, input: JsonObject, metadata: JsonObject = {}) => {
      await world.client.createThread({ threadId: id, entryId: "echo", name: id, metadata });
      await world.client.runOnThread(id, { input });
    };
    await make("t1", { topic: "billing", tags: ["a", "b"], user: { id: "x", name: "y" } }, { owner: "u1" });
    await make("t2", { topic: "shipping", tags: ["c"], user: { id: "z" } }, { owner: "u2" });
    return { ...world, make };
  }
  const idsOf = (body: Record<string, any>) => (body.threads as Array<{ id: string }>).map((thread) => thread.id).sort();

  it("T45B-VALUES-CONTAINMENT-NESTED-AND-LIST: a nested object filter is a subset and a list holds each wanted item, in list and count", async () => {
    const { call } = await seeded();
    const list = (values: unknown) => call("GET", `/studio/v1/threads?${new URLSearchParams({ values: json(values) })}`);
    const count = (values: unknown) => call("POST", "/studio/v1/threads/count", { values });
    expect(idsOf((await list({ input: { user: { id: "x" } } })).body)).toEqual(["t1"]);
    expect((await count({ input: { user: { id: "x" } } })).body).toEqual({ count: 1 });
    expect(idsOf((await list({ input: { topic: "billing" } })).body)).toEqual(["t1"]);
    expect(idsOf((await list({ input: { tags: ["b"] } })).body)).toEqual(["t1"]);
    expect((await count({ input: { tags: ["b", "a", "a"] } })).body).toEqual({ count: 1 });
    expect((await count({ input: { tags: ["a", "c"] } })).body).toEqual({ count: 0 });
    expect((await count({ input: { user: { id: "x", role: "r" } } })).body).toEqual({ count: 0 });
    expect((await count({ input: { tags: "a" } })).body).toEqual({ count: 0 });
    expect((await count({ input: {} })).body).toEqual({ count: 2 });
  });

  it("T45B-VALUES-GUARD-SCOPE: values reads only the caller's scoped candidates, after every other filter", async () => {
    const { call, devStore, client } = await seeded();
    for (const thread of (await client.listThreads()).threads) {
      devStore.threads.update(thread.id, { metadata: { ...thread.metadata, "omega:stamped": ["owner"] } }, new Date().toISOString());
    }
    const reads = vi.spyOn(runViews, "readRunView");
    const mine = await call("GET", `/studio/v1/threads?${new URLSearchParams({ values: json({ input: { topic: "shipping" } }) })}`, undefined, { owner: "u1" });
    expect(mine.status).toBe(200);
    expect(idsOf(mine.body)).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockClear();
    const narrowed = await call("GET", `/studio/v1/threads?${new URLSearchParams({ values: json({ input: {} }), search: "t2" })}`);
    expect(idsOf(narrowed.body)).toEqual(["t2"]);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("T45B-VALUES-GUARD-CAP: more than 1000 candidates refuse with values_scan_too_large, and the page without values does not", async () => {
    const { call, devStore } = await seeded();
    for (let index = 0; index < 1000; index += 1) {
      devStore.threads.create({ id: `bulk-${index}`, entryId: null, name: `bulk ${index}`, metadata: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    }
    const refused = await call("GET", `/studio/v1/threads?${new URLSearchParams({ values: json({ input: { topic: "billing" } }) })}`);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: "values_scan_too_large" });
    expect((await call("GET", "/studio/v1/threads?limit=1")).status).toBe(200);
  }, 60_000);

  it("T45B-VALUES-GUARD-SELECT-NAME: select=name with values and extract reads no more state than values needs", async () => {
    const { call } = await seeded();
    const reads = vi.spyOn(runViews, "readRunView");
    const named = await call("GET", `/studio/v1/threads?${new URLSearchParams({ select: "name", extract: json({ t: "input.topic" }), sort: "name", order: "asc" })}`);
    expect(named.status).toBe(200);
    expect(named.body.threads).toEqual([{ id: "t1", name: "t1" }, { id: "t2", name: "t2" }]);
    expect(reads).not.toHaveBeenCalled();
  });
});

