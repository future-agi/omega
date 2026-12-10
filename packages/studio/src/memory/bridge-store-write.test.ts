// Deterministic omega-bridge/1 transport simulation, NOT an actual Python/LangGraph run.
// Real Studio HTTP routes and the Studio bridge entry kind put and delete items in a scripted child's Store (omega dev only).
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { studioEntryKind } from "../project/entry-kinds.js";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const LANGGRAPH: BridgeDescribedEntry = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: []
};
const PLAIN: AgentWorkflow = {
  id: "plain", name: "Plain workflow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "a", source: "input", target: "final" }]
};

type StoreCall = { readonly route: string; readonly body: Record<string, unknown> };
type Answer = (route: string, body: Record<string, unknown>) => Response | Promise<Response>;

const stamp = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", expires_at: null };
const scripted: Answer = (route, body) => {
  if (!route.endsWith("/store/op")) return Response.json({}, { status: 404 });
  if (body.op === "put") return Response.json({ entryId: body.entryId, result: { item: { namespace: body.namespace, key: body.key, value: body.value, ...stamp } } });
  if (body.op === "delete") return Response.json({ entryId: body.entryId, result: { deleted: body.key !== "absent" } });
  return Response.json({}, { status: 404 });
};

async function serve(options: { readonly entry?: BridgeDescribedEntry; readonly answer?: Answer; readonly serveMode?: boolean; readonly plainTransport?: boolean } = {}) {
  const described = options.entry ?? LANGGRAPH;
  const fixtures = fileURLToPath(new URL("../../../../.omega/bridge-store-write", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const calls: StoreCall[] = [];
  const answer = options.answer ?? scripted;
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    const route = new URL(url).pathname;
    if (route.includes("/store/")) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ route, body });
      return answer(route, body);
    }
    if (!route.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    JSON.parse(String(init.body)) as BridgeRunRequest;
    return new Response(`event: final\ndata: ${JSON.stringify({ output: "done" })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const body = studioEntryKind("bridge")!.load({
    omegaBridgeEntry: true, entry: described, client: bridge, threads: new BridgeThreadStore(dataRoot, described.id), hidden: [], lastLine: () => ""
  }, { module: {}, where: "./omega.studio.json#bridge" });
  const entries: StudioProjectEntry[] = [
    { id: described.id, kind: "bridge", label: described.label, source: { module: "./omega.studio.json#bridge", export: described.id }, body },
    { id: PLAIN.id, kind: "workflow", label: PLAIN.name, source: { module: "./plain.ts", export: "workflow" },
      body: { workflow: PLAIN, agents: [], tools: [], fixture: { workflow: PLAIN } } }
  ];
  const project = { root, name: "bridge-store-write", source: "manifest" as const, secretValues: [], entries };
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project,
    ...(options.serveMode === true ? { identity: { mode: "serve" as const } } : {}) });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token, ...(options.plainTransport ? {} : { fetch: decidedFetch }) });
  return { calls, url: server.url, client };
}

async function runOf(client: StudioClient, entryId = LANGGRAPH.id) {
  const thread = await client.createThread({ entryId });
  const run = await client.runOnThread(thread.id, { input: "hello" });
  expect(run.status).toBe("succeeded");
  return run.id;
}
const itemPath = (runId: string, query = "") => `/studio/v1/runs/${encodeURIComponent(runId)}/memory/store/item${query}`;
const SECRET = "SECRET-VALUE-9f2c";
const FIXED_SERVE = "omega serve does not change a LangGraph entry's Store through a run; edit it in omega dev.";

describe("LangGraph Store editing in the Memory drawer (omega dev, through the Studio server)", () => {
  it("PUT stores one item through the entry's own Store op and answers the stored item", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    const stored = await client.send("PUT", itemPath(runId), { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } });
    expect(stored).toEqual({ available: true, item: { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } } });
    expect(calls).toEqual([{ route: "/omega-bridge/v1/store/op", body: { op: "put", entryId: "graph", namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } } }]);
  });

  it("PUT forwards a ttl in minutes, and null for no expiry", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    await client.send("PUT", itemPath(runId), { namespace: ["a"], key: "k", value: {}, ttl: 30 });
    await client.send("PUT", itemPath(runId), { namespace: ["a"], key: "k", value: {}, ttl: null });
    expect(calls.map((call) => call.body.ttl)).toEqual([30, null]);
  });

  it("DELETE removes one item and says whether it was there", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    await expect(client.send("DELETE", itemPath(runId, "?namespace=users.u1&key=prefs"))).resolves.toEqual({ available: true, deleted: true });
    await expect(client.send("DELETE", itemPath(runId, "?namespace=users.u1&key=absent"))).resolves.toEqual({ available: true, deleted: false });
    expect(calls).toEqual([
      { route: "/omega-bridge/v1/store/op", body: { op: "delete", entryId: "graph", namespace: ["users", "u1"], key: "prefs" } },
      { route: "/omega-bridge/v1/store/op", body: { op: "delete", entryId: "graph", namespace: ["users", "u1"], key: "absent" } }
    ]);
  });

  it("puts and deletes dev Store items with the default client transport", async () => {
    const { client, calls } = await serve({ plainTransport: true });
    const runId = await runOf(client);
    const item = { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } };
    await expect(client.putRunStoreItem(runId, item)).resolves.toEqual({ available: true, item });
    await expect(client.deleteRunStoreItem(runId, item.namespace, item.key)).resolves.toEqual({ available: true, deleted: true });
    expect(calls).toEqual([
      { route: "/omega-bridge/v1/store/op", body: { op: "put", entryId: "graph", ...item } },
      { route: "/omega-bridge/v1/store/op", body: { op: "delete", entryId: "graph", namespace: item.namespace, key: item.key } }
    ]);
  });

  it("the client has putRunStoreItem and deleteRunStoreItem", async () => {
    const { client } = await serve();
    const runId = await runOf(client);
    await expect(client.putRunStoreItem(runId, { namespace: ["a", "b"], key: "k", value: { n: 1 } }))
      .resolves.toEqual({ available: true, item: { namespace: ["a", "b"], key: "k", value: { n: 1 } } });
    await expect(client.deleteRunStoreItem(runId, ["a", "b"], "k")).resolves.toEqual({ available: true, deleted: true });
  });

  it("under omega serve both are refused with one fixed 403 and the child is never called", async () => {
    const { client, calls } = await serve({ serveMode: true });
    const runId = await runOf(client);
    await expect(client.send("PUT", itemPath(runId), { namespace: ["a"], key: "k", value: { x: SECRET } })).rejects.toMatchObject({ status: 403, message: FIXED_SERVE });
    await expect(client.send("DELETE", itemPath(runId, "?namespace=a&key=k"))).rejects.toMatchObject({ status: 403, message: FIXED_SERVE });
    expect(calls).toEqual([]);
  });

  it("refuses malformed or oversized writes with 400 before calling the child, and never echoes the value", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    const bad: unknown[] = [
      { namespace: ["a"], key: "k", value: "text" }, { namespace: ["a"], key: "k", value: [SECRET] }, { namespace: ["a"], key: "k" },
      { namespace: [], key: "k", value: {} }, { namespace: ["a.b"], key: "k", value: {} }, { namespace: ["*"], key: "k", value: {} },
      { namespace: Array.from({ length: 17 }, () => "a"), key: "k", value: {} }, { namespace: ["a"], key: "", value: {} },
      { namespace: ["a"], key: "k".repeat(1025), value: {} }, { namespace: "a", key: "k", value: {} },
      { namespace: ["a"], key: "k", value: {}, ttl: 0 }, { namespace: ["a"], key: "k", value: {}, ttl: "5" }, { namespace: ["a"], key: "k", value: {}, ttl: -1 },
      { namespace: ["a"], key: "k", value: { x: SECRET }, entryId: "other" }, { namespace: ["a"], key: "k", value: { x: SECRET }, op: "delete" },
      { namespace: ["a"], key: "k", value: { x: SECRET }, index: ["x"] }, null, [1]
    ];
    for (const body of bad) {
      const error = await client.send("PUT", itemPath(runId), body).then(() => undefined, (caught: unknown) => caught as { status: number; code: string; message: string });
      expect(error, JSON.stringify(body)).toMatchObject({ status: 400, code: "invalid_request" });
      expect(error?.message).not.toContain(SECRET);
    }
    for (const query of ["", "?namespace=a", "?key=k", "?namespace=&key=k", "?namespace=a..b&key=k", "?namespace=*&key=k"]) {
      await expect(client.send("DELETE", itemPath(runId, query)), query).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    }
    const response = await decidedFetch(`${(client as unknown as { base: string }).base}${itemPath(runId)}`, { method: "PUT", body: "{not json",
      headers: { "content-type": "application/json", authorization: `Bearer ${(client as unknown as { options: { token: string } }).options.token}` } });
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it.each([
    ["the Store is full", { error: "store_cap_exceeded" }, 413, "Store unavailable: the Store is full or the value is too large. Delete items or shorten the value."],
    ["the value is too large", { error: "store_op_too_large" }, 413, "Store unavailable: the Store is full or the value is too large. Delete items or shorten the value."],
    ["the entry's Store has no TTL configured", { error: "store_ttl_unconfigured" }, 400, "Store unavailable: this entry's Store does not take an expiry."],
    ["an older child", { error: "store_op_unsupported" }, 409, "Store unavailable: this graph does not use the bridge's Store (it brings its own store, or the bridge is older)."],
    ["a child failure", { error: "boom" }, 500, "Store unavailable: the bridge did not answer."]
  ] as const)("answers %s with fixed text, never the value", async (_name, error, status, reason) => {
    const { client } = await serve({ answer: () => Response.json(error, { status }) });
    const runId = await runOf(client);
    const put = await client.send("PUT", itemPath(runId), { namespace: ["a"], key: "k", value: { x: SECRET }, ttl: 5 });
    expect(put).toEqual({ available: false, reason });
    const del = await client.send("DELETE", itemPath(runId, "?namespace=a&key=k"));
    expect(del).toEqual({ available: false, reason });
    expect(JSON.stringify([put, del])).not.toContain(SECRET);
  });

  it("answers a transport failure without its address, and a mismatched reply as invalid", async () => {
    const down = await serve({ answer: () => { throw new Error("connection refused at 127.0.0.1:1"); } });
    const runId = await runOf(down.client);
    const failed = await down.client.send("PUT", itemPath(runId), { namespace: ["a"], key: "k", value: {} });
    expect(failed).toMatchObject({ available: false });
    expect(JSON.stringify(failed)).not.toContain("127.0.0.1");
    const odd = await serve({ answer: () => Response.json({ entryId: "other", result: { deleted: true } }) });
    const oddRun = await runOf(odd.client);
    await expect(odd.client.send("DELETE", itemPath(oddRun, "?namespace=a&key=k"))).resolves.toMatchObject({ available: false });
  });

  it("writes nothing for an Omega entry or a non-LangGraph bridge entry, and 404s an unknown run", async () => {
    const { client, calls } = await serve({ entry: { ...LANGGRAPH, framework: null } });
    for (const runId of [await runOf(client), await runOf(client, PLAIN.id)]) {
      await expect(client.send("PUT", itemPath(runId), { namespace: ["a"], key: "k", value: {} })).resolves.toMatchObject({ available: false });
      await expect(client.send("DELETE", itemPath(runId, "?namespace=a&key=k"))).resolves.toMatchObject({ available: false });
    }
    expect(calls).toEqual([]);
    await expect(client.send("PUT", itemPath("run_missing"), { namespace: ["a"], key: "k", value: {} })).rejects.toMatchObject({ status: 404 });
    await expect(client.send("DELETE", itemPath("run_missing", "?namespace=a&key=k"))).rejects.toMatchObject({ status: 404 });
  });

  it("needs the token", async () => {
    const { url, client } = await serve();
    const runId = await runOf(client);
    expect((await decidedFetch(`${url}${itemPath(runId)}`, { method: "PUT", body: "{}" })).status).toBe(401);
    expect((await decidedFetch(`${url}${itemPath(runId, "?namespace=a&key=k")}`, { method: "DELETE" })).status).toBe(401);
  });

  it("rejects a bare Store PUT with 401", async () => {
    const { url, client, calls } = await serve();
    const runId = await runOf(client);
    expect((await fetch(`${url}${itemPath(runId)}`, { method: "PUT", body: "{}" })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("rejects a bare Store DELETE with 401", async () => {
    const { url, client, calls } = await serve();
    const runId = await runOf(client);
    expect((await fetch(`${url}${itemPath(runId, "?namespace=a&key=k")}`, { method: "DELETE" })).status).toBe(401);
    expect(calls).toEqual([]);
  });
});
