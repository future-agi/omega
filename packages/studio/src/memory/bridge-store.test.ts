// Deterministic omega-bridge/1 transport simulation, NOT an actual Python/LangGraph run.
// Real Studio HTTP routes and the Studio bridge entry kind read a scripted child's read-only Store.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, type StudioRunMemory } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { studioEntryKind } from "../project/entry-kinds.js";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { remoteProject } from "../worker/remote-project.js";
import type { StudioWorkerProject } from "../worker/messages.js";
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
const UNAVAILABLE = "This entry does not expose its memory store here.";

type StoreCall = { readonly route: string; readonly body: Record<string, unknown> };
type Answer = (route: string, body: Record<string, unknown>) => Response | Promise<Response>;

const items = [
  { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } },
  { namespace: ["users", "u1"], key: "notes", value: { text: "likes tea" } }
];
const scripted: Answer = (route, body) => {
  if (route.endsWith("/store/namespaces")) return Response.json({ entryId: body.entryId, namespaces: [["users", "u1"], ["users", "u2"]] });
  if (route.endsWith("/store/search")) return Response.json({ entryId: body.entryId, items });
  if (route.endsWith("/store/item")) {
    if (body.key === "absent") return Response.json({ error: "store_item_not_found" }, { status: 404 });
    return Response.json({ entryId: body.entryId, item: { namespace: body.namespace, key: body.key, value: { theme: "dark" } } });
  }
  return Response.json({}, { status: 404 });
};

async function serve(options: { readonly entry?: BridgeDescribedEntry; readonly answer?: Answer; readonly remote?: boolean; readonly serveMode?: boolean;
  readonly workerReply?: unknown } = {}) {
  const described = options.entry ?? LANGGRAPH;
  const fixtures = fileURLToPath(new URL("../../../../.omega/bridge-store-read", import.meta.url));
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
  const project = { root, name: "bridge-store-read", source: "manifest" as const, secretValues: [], entries };
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: options.remote === true ? remoteOf(project, body, options.workerReply) : project,
    ...(options.serveMode === true ? { identity: { mode: "serve" as const } } : {}) });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return { calls, url: server.url, client: new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch }) };
}

/** The parent's view of the same project through the worker seam, answering store reads from the loaded app. */
function remoteOf(project: { readonly root: string; readonly name: string; readonly entries: readonly StudioProjectEntry[] }, body: StudioEntryBody, workerReply?: unknown) {
  const app = body.fixture!.app as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const description: StudioWorkerProject = {
    name: project.name, root: project.root, source: "manifest", secretValues: [],
    entries: project.entries.map((entry) => ({
      id: entry.id, kind: entry.kind, label: entry.label, source: entry.source,
      body: { workflow: entry.body!.workflow, agents: [], tools: [], runnable: true }
    }))
  } as unknown as StudioWorkerProject;
  const local = new Map(project.entries.map((entry) => [entry.id, entry.body!.fixture!.app as unknown as { runWorkflow: (...args: unknown[]) => Promise<never> }]));
  return remoteProject(description, 1,
    (_generation, attempt) => local.get(attempt.entryId)!.runWorkflow(undefined, attempt.input, attempt.options) as never,
    undefined, undefined, undefined, undefined, undefined,
    (_generation, request) => workerReply !== undefined ? Promise.resolve(workerReply) as never : typeof app.readBridgeStore === "function" && request.entryId === LANGGRAPH.id
      ? app.readBridgeStore(request.read) as never : Promise.resolve({ status: "unsupported" }) as never);
}

async function runOf(client: StudioClient, entryId = LANGGRAPH.id) {
  const thread = await client.createThread({ entryId });
  const run = await client.runOnThread(thread.id, { input: "hello" });
  expect(run.status).toBe("succeeded");
  return run.id;
}

describe("LangGraph Store in the Memory drawer (read-only, through the Studio server)", () => {
  it("marks a LangGraph bridge run's memory as having a Store, and leaves Omega entries unchanged", async () => {
    const { client } = await serve();
    const memory: StudioRunMemory = await client.getRunMemory(await runOf(client));
    expect(memory).toEqual({ available: false, reason: UNAVAILABLE, entryStore: true });
    const plain = await client.getRunMemory(await runOf(client, PLAIN.id));
    expect(plain).toEqual({ available: false, reason: UNAVAILABLE });
  });

  it("does not offer or read the Store under omega serve (the Store is entry-wide, so a run's owner check cannot scope it)", async () => {
    const { client, calls } = await serve({ serveMode: true });
    const runId = await runOf(client);
    const memory: StudioRunMemory = await client.getRunMemory(runId);
    expect(memory).toEqual({ available: false, reason: UNAVAILABLE });
    const refused = { available: false, reason: "omega serve does not read a LangGraph entry's Store through a run." };
    await expect(client.listRunStoreNamespaces(runId, { prefix: ["users"], limit: 10 })).resolves.toEqual(refused);
    await expect(client.searchRunStore(runId, { namespacePrefix: ["users"], limit: 10 })).resolves.toEqual(refused);
    await expect(client.getRunStoreItem(runId, ["users", "u1"], "prefs")).resolves.toEqual(refused);
    expect(calls).toEqual([]);
  });

  it("lists namespaces under a prefix with a bounded limit, sending the entry id", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    await expect(client.listRunStoreNamespaces(runId, { prefix: ["users"], limit: 10 }))
      .resolves.toEqual({ available: true, namespaces: [["users", "u1"], ["users", "u2"]] });
    expect(calls).toEqual([{ route: "/omega-bridge/v1/store/namespaces", body: { entryId: "graph", prefix: ["users"], limit: 10, offset: 0 } }]);
    await expect(client.listRunStoreNamespaces(runId)).resolves.toMatchObject({ available: true });
    expect(calls[1]?.body).toEqual({ entryId: "graph", prefix: [], limit: 100, offset: 0 });
  });

  it("searches items by namespace prefix, JSON filter query and limit", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    await expect(client.searchRunStore(runId, { namespacePrefix: ["users", "u1"], filter: { theme: "dark" }, limit: 5 }))
      .resolves.toEqual({ available: true, items });
    expect(calls).toEqual([{ route: "/omega-bridge/v1/store/search",
      body: { entryId: "graph", namespacePrefix: ["users", "u1"], filter: { theme: "dark" }, limit: 5, offset: 0 } }]);
    await client.searchRunStore(runId);
    expect(calls[1]?.body).toEqual({ entryId: "graph", namespacePrefix: [], limit: 20, offset: 0 });
  });

  // A child that pages like the native Store: `limit` of `all` starting at `offset`.
  const paging = (total: number, kind: "namespaces" | "items"): Answer => (route, body) => {
    const from = Number(body.offset), to = from + Number(body.limit);
    if (kind === "namespaces") {
      return Response.json({ entryId: body.entryId, namespaces: Array.from({ length: total }, (_, index) => ["users", `u${String(index).padStart(3, "0")}`]).slice(from, to) });
    }
    return Response.json({ entryId: body.entryId, items: Array.from({ length: total }, (_, index) => ({ namespace: ["users"], key: `k${String(index).padStart(3, "0")}`, value: { index } })).slice(from, to) });
  };

  it("STORE-PAGE-2-OF-150: the second page of 150 namespaces returns the rest, and a full page names where the next begins", async () => {
    const { client, calls } = await serve({ answer: paging(150, "namespaces") });
    const runId = await runOf(client);
    const first = await client.listRunStoreNamespaces(runId);
    expect(first).toMatchObject({ available: true, nextOffset: 100 });
    expect(first.available && first.namespaces).toHaveLength(100);
    const second = await client.listRunStoreNamespaces(runId, { offset: 100 });
    expect(second.available && second.namespaces.map((namespace) => namespace[1])).toEqual(Array.from({ length: 50 }, (_, index) => `u${String(100 + index).padStart(3, "0")}`));
    expect(second).not.toHaveProperty("nextOffset"); // A short page is the last.
    expect(calls.map((call) => call.body.offset)).toEqual([0, 100]);
  });

  it("STORE-PAGE-ITEMS: an item search pages the same way (nextOffset on a full page, none on the last)", async () => {
    const { client } = await serve({ answer: paging(25, "items") });
    const runId = await runOf(client);
    const first = await client.searchRunStore(runId, { limit: 20 });
    expect(first).toMatchObject({ available: true, nextOffset: 20 });
    const second = await client.searchRunStore(runId, { limit: 20, offset: 20 });
    expect(second.available && second.items).toHaveLength(5);
    expect(second).not.toHaveProperty("nextOffset");
  });

  it("STORE-SUFFIX-MAXDEPTH-FORWARDED: namespace suffix and maxDepth reach the bridge request, in the client, the route and through the worker", async () => {
    for (const remote of [false, true]) {
      // The child answers only namespaces the request's conditions admit (the client refuses any other reply).
      const matching: Answer = (route, body) => route.endsWith("/store/namespaces") ? Response.json({ entryId: body.entryId, namespaces: [["users", "u1"]] }) : scripted(route, body);
      const { client, calls } = await serve({ remote, answer: matching });
      const runId = await runOf(client);
      await expect(client.listRunStoreNamespaces(runId, { prefix: ["users"], suffix: ["u1"], maxDepth: 3, limit: 5, offset: 10 })).resolves.toMatchObject({ available: true });
      expect(calls).toEqual([{ route: "/omega-bridge/v1/store/namespaces",
        body: { entryId: "graph", prefix: ["users"], suffix: ["u1"], maxDepth: 3, limit: 5, offset: 10 } }]);
      await client.listRunStoreNamespaces(runId);
      expect(calls[1]?.body).toEqual({ entryId: "graph", prefix: [], limit: 100, offset: 0 }); // Absent options stay absent.
    }
  });

  it("STORE-BOUNDS-400: out-of-bounds paging, suffix and maxDepth are 400 before the child is called", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    const base = `/studio/v1/runs/${encodeURIComponent(runId)}/memory/store`;
    for (const query of ["namespaces?offset=10001", "namespaces?suffix=a..b", "namespaces?maxDepth=0", "namespaces?maxDepth=17", "namespaces?maxDepth=x",
      "namespaces?maxDepth=1.5", `namespaces?suffix=${Array(17).fill("a").join(".")}`, "items?offset=10001", "items?offset=1.5"]) {
      await expect(client.send("GET", `${base}/${query}`), query).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    }
    expect(calls).toEqual([]);
  });

  it("shows one item, and answers a missing key as found=null rather than an error", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    await expect(client.getRunStoreItem(runId, ["users", "u1"], "prefs"))
      .resolves.toEqual({ available: true, item: { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" } } });
    expect(calls[0]).toEqual({ route: "/omega-bridge/v1/store/item", body: { entryId: "graph", namespace: ["users", "u1"], key: "prefs" } });
    await expect(client.getRunStoreItem(runId, ["users", "u1"], "absent")).resolves.toEqual({ available: true, item: null });
  });

  it.each([
    ["an older child or a graph with its own store", () => Response.json({ error: "store_read_unsupported" }, { status: 409 })],
    ["a child failure", () => Response.json({ error: "boom" }, { status: 500 })],
    ["a reply that does not match the request", () => Response.json({ entryId: "other", namespaces: [] })],
    ["a transport failure", () => { throw new Error("connection refused at 127.0.0.1:1"); }]
  ] as const)("turns %s into a clear Store unavailable state, never a crash", async (_name, fail) => {
    const { client } = await serve({ answer: () => fail() });
    const runId = await runOf(client);
    for (const result of [await client.listRunStoreNamespaces(runId), await client.searchRunStore(runId), await client.getRunStoreItem(runId, ["users"], "k")]) {
      expect(result.available).toBe(false);
      expect(Object.hasOwn(result, "reason") ? (result as { reason: string }).reason : "").toMatch(/^Store unavailable/);
      expect(JSON.stringify(result)).not.toContain("127.0.0.1");
    }
  });

  it("refuses unbounded or malformed reads with 400 before calling the child", async () => {
    const { client, calls, url } = await serve();
    const runId = await runOf(client);
    const base = `/studio/v1/runs/${encodeURIComponent(runId)}/memory/store`;
    for (const query of ["namespaces?limit=0", "namespaces?limit=101", "namespaces?limit=x", "namespaces?offset=-1", "namespaces?prefix=a..b",
      "items?limit=1000", "items?filter=%7Bnot-json", "items?filter=%5B1%5D", "item?namespace=a", "item?key=k", "item?namespace=&key=k"]) {
      await expect(client.send("GET", `${base}/${query}`), query).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    }
    expect(calls).toEqual([]);
    expect((await decidedFetch(`${url}${base}/namespaces`)).status).toBe(401);
  });

  it("rejects a bare Store namespaces read with 401", async () => {
    const { client, calls, url } = await serve();
    const runId = await runOf(client);
    const base = `/studio/v1/runs/${encodeURIComponent(runId)}/memory/store`;
    expect((await fetch(`${url}${base}/namespaces`)).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("reads no Store for an Omega entry or a non-LangGraph bridge entry, and 404s an unknown run", async () => {
    const { client, calls } = await serve({ entry: { ...LANGGRAPH, framework: null } });
    const bridgeRun = await runOf(client);
    expect(await client.getRunMemory(bridgeRun)).toEqual({ available: false, reason: UNAVAILABLE });
    for (const runId of [bridgeRun, await runOf(client, PLAIN.id)]) {
      for (const result of [await client.listRunStoreNamespaces(runId), await client.searchRunStore(runId), await client.getRunStoreItem(runId, ["users"], "k")]) {
        expect(result).toMatchObject({ available: false });
      }
    }
    expect(calls).toEqual([]);
    await expect(client.listRunStoreNamespaces("run_missing")).rejects.toMatchObject({ status: 404 });
  });

  it("reads the Store through the worker seam the same way", async () => {
    const { client, calls } = await serve({ remote: true });
    const runId = await runOf(client);
    expect(await client.getRunMemory(runId)).toMatchObject({ entryStore: true });
    await expect(client.searchRunStore(runId, { namespacePrefix: ["users"] })).resolves.toEqual({ available: true, items });
    await expect(client.getRunStoreItem(runId, ["users", "u1"], "absent")).resolves.toEqual({ available: true, item: null });
    expect(calls.map((call) => call.route)).toEqual(["/omega-bridge/v1/store/search", "/omega-bridge/v1/store/item"]);
  });

  it.each([
    ["a null reply", "namespaces", null],
    ["a string reply", "items", "garbage"],
    ["a number reply", "item", 5],
    ["namespaces that are not an array", "namespaces", { status: "ok", namespaces: 5 }],
    ["a namespace that is not an array", "namespaces", { status: "ok", namespaces: ["users"] }],
    ["a namespace part that is not a string", "namespaces", { status: "ok", namespaces: [["users", 1]] }],
    ["items that are not an array", "items", { status: "ok", items: 5 }],
    ["items that are not objects", "items", { status: "ok", items: [1] }],
    ["an item namespace with a non-string part", "items", { status: "ok", items: [{ namespace: ["a", 2], key: "k", value: {} }] }],
    ["an item key that is not a string", "items", { status: "ok", items: [{ namespace: ["a"], key: 3, value: {} }] }],
    ["an item value that is not an object", "items", { status: "ok", items: [{ namespace: ["a"], key: "k", value: "x" }] }],
    ["an item that is not an object", "item", { status: "ok", item: 7 }],
    ["an item with a null value", "item", { status: "ok", item: { namespace: ["a"], key: "k", value: null } }],
    // A reply that looks like a Studio answer is still the worker's: it is checked, never passed through.
    ["namespaces carrying their own available", "namespaces", { available: true, namespaces: [["a"]] }],
    ["items carrying their own available", "items", { available: false, reason: "x" }],
    ["an item carrying its own available", "item", { available: true, item: { namespace: ["a"], key: "k", value: {} } }],
    // Only own fields count: a reply whose status or answer is inherited, or read through an accessor, answered something
    // else, and so does an empty object or an array. None of them reads as the bridge not answering.
    ["a reply whose status and namespaces are inherited", "namespaces", Object.create({ status: "ok", namespaces: [["a"]] }) as object],
    ["a reply whose status is inherited", "items", Object.assign(Object.create({ status: "ok" }) as object, { items: [] })],
    ["a reply whose status is an accessor", "item",
      Object.defineProperty({ item: { namespace: ["a"], key: "k", value: {} } }, "status", { enumerable: true, get: () => "ok" })],
    ["an ok reply whose namespaces are inherited", "namespaces", Object.assign(Object.create({ namespaces: [["a"]] }) as object, { status: "ok" })],
    ["an ok reply whose items are inherited", "items", Object.assign(Object.create({ items: [] }) as object, { status: "ok" })],
    ["an ok reply whose item is inherited", "item",
      Object.assign(Object.create({ item: { namespace: ["a"], key: "k", value: {} } }) as object, { status: "ok" })],
    ["an empty object for namespaces", "namespaces", {}],
    ["an empty object for items", "items", {}],
    ["an empty object for an item", "item", {}],
    ["an empty array for namespaces", "namespaces", []],
    ["an empty array for items", "items", []],
    ["an empty array for an item", "item", []]
  ] as const)("answers %s from the worker as Store unavailable (invalid), never a 500 or a passthrough", async (_name, route, workerReply) => {
    const { client } = await serve({ remote: true, workerReply });
    const runId = await runOf(client);
    const result = await (route === "namespaces" ? client.listRunStoreNamespaces(runId) : route === "items" ? client.searchRunStore(runId)
      : client.getRunStoreItem(runId, ["users"], "k"));
    expect(result).toEqual({ available: false, reason: "Store unavailable: the bridge did not accept this read, or answered something else." });
  });

  it.each([
    ["no namespaces", "namespaces", { status: "ok", namespaces: [] }, { available: true, namespaces: [] }],
    ["no items", "items", { status: "ok", items: [] }, { available: true, items: [] }]
  ] as const)("keeps an ok worker reply with %s available (an empty answer is still an answer)", async (_name, route, workerReply, expected) => {
    const { client } = await serve({ remote: true, workerReply });
    const runId = await runOf(client);
    const result = await (route === "namespaces" ? client.listRunStoreNamespaces(runId) : client.searchRunStore(runId));
    expect(result).toEqual(expected);
  });

  it("offers no write or delete for a bridge Store", async () => {
    const { client, calls } = await serve();
    const runId = await runOf(client);
    const base = `/studio/v1/runs/${encodeURIComponent(runId)}/memory/store`;
    for (const [method, route] of [["POST", "items"], ["PUT", "item"], ["DELETE", "item"], ["PATCH", "item"]] as const) {
      await expect(client.send(method, `${base}/${route}`, {}), `${method} ${route}`).rejects.toMatchObject({ status: expect.any(Number) });
    }
    await expect(client.createRunMemory(runId, { content: "x" })).rejects.toMatchObject({ status: 409, code: "memory_unavailable" });
    expect(calls).toEqual([]);
  });
});
