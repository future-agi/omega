// Thread read filters (#9045b r2) on real Studio HTTP routes over a SQLite dev store; deterministic workflow, no model call:
// POST history equals GET history, and metadata filters ignore server-owned keys.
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

describe("POST /studio/v1/threads/{id}/history", () => {
  async function seeded() {
    const world = await start();
    const thread = (await world.client.createThread({ entryId: "echo" })).id;
    const first = await world.client.runOnThread(thread, { input: "one", metadata: { user: "ada", tier: { level: 1 } } });
    const second = await world.client.runOnThread(thread, { input: "two", metadata: { user: "grace" } });
    const all = (await world.call("GET", `/studio/v1/threads/${enc(thread)}/history`)).body as StudioHistoryPage;
    return { ...world, thread, first, second, all };
  }

  it("T45B-POST-HISTORY-EQUALS-GET: the same items, page and cursor as the GET form for each limit, before, metadata and checkpoint", async () => {
    const { call, thread, first, all } = await seeded();
    expect(all.items.length).toBeGreaterThan(3);
    const ids = all.items.map((item) => item.checkpoint.id);
    const path = `/studio/v1/threads/${enc(thread)}/history`;
    const table: Array<[Record<string, unknown>, Record<string, string>]> = [
      [{}, {}],
      [{ limit: 2 }, { limit: "2" }],
      [{ limit: 2, before: ids[1] }, { limit: "2", before: ids[1]! }],
      [{ before: { configurable: { checkpoint_id: ids[0] } } }, { before: ids[0]! }],
      [{ before: { checkpoint_id: ids[0] } }, { before: ids[0]! }],
      [{ metadata: { user: "ada" } }, { metadata: json({ user: "ada" }) }],
      [{ metadata: { run_id: first.id }, limit: 1 }, { metadata: json({ run_id: first.id }), limit: "1" }],
      [{ checkpoint: { checkpoint_ns: "", checkpoint_id: ids[2], thread_id: thread } }, { checkpoint: ids[2]! }],
      [{ checkpoint: { checkpoint_id: ids[1] }, metadata: { source: "loop" }, limit: 2 }, { checkpoint: ids[1]!, metadata: json({ source: "loop" }), limit: "2" }]
    ];
    for (const [body, query] of table) {
      const viaGet = await call("GET", `${path}?${new URLSearchParams(query)}`);
      const viaPost = await call("POST", path, body);
      expect(viaGet.status, json(body)).toBe(200);
      expect(viaPost, json(body)).toEqual(viaGet);
    }
    // An unknown checkpoint answers the same 404 on both.
    const missingGet = await call("GET", `${path}?before=nope`);
    expect(missingGet.status).toBe(404);
    expect(await call("POST", path, { before: "nope" })).toEqual(missingGet);
    // An unknown thread and an empty body.
    expect((await call("POST", `/studio/v1/threads/nope/history`, {})).status).toBe(404);
    expect(await call("POST", path, undefined)).toEqual(await call("GET", path));
  });

  it("T45B-POST-HISTORY-UNKNOWN-FIELD-400: an unknown or badly typed field is a 400 that names it", async () => {
    const { call, thread } = await seeded();
    const path = `/studio/v1/threads/${enc(thread)}/history`;
    for (const [body, field] of [[{ offset: 1 }, "offset"], [{ limit: "2" }, "limit"], [{ checkpoint: { checkpoint_id: "x", extra: 1 } }, "checkpoint.extra"],
      [{ checkpoint: { checkpoint_id: "x", thread_id: "other" } }, "checkpoint.thread_id"]] as const) {
      const refused = await call("POST", path, body);
      expect(refused.status, json(body)).toBe(400);
      expect(refused.body.error, json(body)).toMatchObject({ code: "invalid_request", details: { field } });
    }
  });
});

describe("metadata filters ignore server-owned keys", () => {
  const OWNED = ["studioNote", "studioSecret", "workflowApprovals", "workflowResumes", "workflowRunClaim", "threadState"];

  it("T45B-SERVER-OWNED-KEYS-MATCH-NOTHING: a filter naming a studio* key or one of the four names matches nothing, on history, search and count", async () => {
    const { client, call } = await start();
    const planted = Object.fromEntries(OWNED.map((key) => [key, "probe"]));
    const thread = (await client.createThread({ entryId: "echo", name: "owned", metadata: { team: "a", ...planted } })).id;
    await client.runOnThread(thread, { input: "x", metadata: { team: "a" } });
    const history = `/studio/v1/threads/${enc(thread)}/history`;
    const control = await call("GET", `${history}?${new URLSearchParams({ metadata: json({ team: "a" }) })}`);
    expect(control.body.items.length).toBeGreaterThan(0);
    expect((await call("GET", `/studio/v1/threads?${new URLSearchParams({ metadata: json({ team: "a" }) })}`)).body.total).toBe(1);
    for (const key of OWNED) {
      for (const filter of [{ [key]: "probe" }, { team: "a", [key]: "probe" }, { [key]: {} }]) {
        const viaGet = await call("GET", `${history}?${new URLSearchParams({ metadata: json(filter) })}`);
        expect(viaGet.body, `history ${json(filter)}`).toEqual({ order: "newest_first", items: [], before: null });
        expect((await call("POST", history, { metadata: filter })).body, `post history ${json(filter)}`).toEqual(viaGet.body);
        const listed = await call("GET", `/studio/v1/threads?${new URLSearchParams({ metadata: json(filter) })}`);
        expect([listed.status, listed.body.total, listed.body.threads], `search ${json(filter)}`).toEqual([200, 0, []]);
        expect((await call("POST", "/studio/v1/threads/count", { metadata: filter })).body, `count ${json(filter)}`).toEqual({ count: 0 });
      }
    }
  });

  it.skip("K9660-FILTER-IGNORES-PRESET-KEY: a filter on the preset-injected context key matches nothing (DEPENDENCY: fi-sdk #9793)", () => {});
});
