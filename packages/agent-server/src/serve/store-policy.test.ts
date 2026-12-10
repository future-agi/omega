// Tests-only RED: real public startup, HTTP, SQLite and native modules; no missing product imports.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MemoryEmbedder } from "@omega/core";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import type { ServeAuthRequest, ServePrincipal } from "./auth/actions.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const ITEMS = "/studio/v1/store/items";
const SEARCH = `${ITEMS}/search`;
const NAMESPACES = "/studio/v1/store/namespaces";
const A = ["tenant", "a"];
const B = ["tenant", "b"];
const FORBIDDEN = { status: 403, body: { error: { code: "forbidden", message: "Store access refused." } } };
const NOT_FOUND = { status: 404, body: { error: { code: "not_found", message: "No live item has this namespace and key." } } };
type PolicyRequest = {
  principal: ServePrincipal;
  value: Record<string, unknown>;
  operation: { operationId: string; resource: "store"; action: string; method: string; pathname: string };
};
type Policy = (request: PolicyRequest) => { namespacePrefix: readonly string[] } | Promise<{ namespacePrefix: readonly string[] }>;
// Structural extension intentionally collects on the composed S1/S3 base.
type Options = Partial<AgentServerOptions> & {
  storePolicy?: Policy;
  memoryStore?: { clock?: () => number; embedder?: MemoryEmbedder };
};
const identity = (prefix: unknown = A, id = "alice") => ({ kind: "user" as const, id, attributes: { storeNamespacePrefix: prefix } });
const scoped = (storePolicy: Policy = () => ({ namespacePrefix: A })): Options => ({ authenticate: () => identity(), storePolicy });
const itemUrl = (namespace: string[], key = "row", refresh = false) => `${ITEMS}?${new URLSearchParams({
  namespace: JSON.stringify(namespace), key, ...(refresh ? { refresh_ttl: "true" } : {})
})}`;
const put = (namespace: string[], key = "row", value: Record<string, unknown> = { text: "original" }) => ({ namespace, key, value });
let directory: string;
let sequence = 0;
const handles = new Set<AgentServerHandle>();
beforeAll(async () => { await mkdir(SCRATCH, { recursive: true }); directory = await mkdtemp(path.join(SCRATCH, "store-policy-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  for (const handle of handles) await handle.close();
  handles.clear();
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });
const location = () => path.join(directory, `store-${++sequence}.sqlite`);
async function serve(storePath = location(), extra: Options = {}, time = { now: 1_000 }) {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, ...extra,
    memoryStore: { clock: () => time.now, ...extra.memoryStore } });
  handles.add(handle);
  return {
    handle, token, storePath,
    async close() { await handle.close(); handles.delete(handle); },
    async call(method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(handle.url + route, { method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    }
  };
}
// Never fake a store. These spies observe only the forbidden downstream SQLite resource.
async function watched(extra: Options) {
  const opened = vi.spyOn(StudioDevStore, "open");
  const server = await serve(undefined, extra);
  const store = await opened.mock.results[opened.mock.results.length - 1]!.value as StudioDevStore;
  opened.mockRestore();
  const prepare = vi.spyOn(store.sqlite, "prepare");
  const exec = vi.spyOn(store.sqlite, "exec");
  return { ...server, storeCalls: () => [...prepare.mock.calls, ...exec.mock.calls]
    .filter(args => String(args[0]).includes("serve_memory_items")) };
}
async function seeded(time = { now: 1_000 }) {
  const server = await serve(undefined, {}, time);
  for (const namespace of [A, B, []]) {
    expect((await server.call("PUT", ITEMS, { ...put(namespace), ttlSeconds: 2 })).status).toBe(200);
  }
  await server.close();
  return server.storePath;
}
function provider(onDocuments?: () => Promise<void>) {
  const documents: string[] = [];
  const calls: string[] = [];
  const embedder: MemoryEmbedder = { id: "synthetic-policy-space", embed: () => [1, 0],
    embedMany: async (texts, kind) => {
      calls.push(kind ?? "unspecified");
      if (kind === "document") { documents.push(...texts); await onDocuments?.(); }
      return texts.map(text => ({ vector: kind === "query" || text.includes("FOREIGN") ? [1, 0] : [0.8, 0.6] }));
    } };
  return { embedder, documents, calls };
}
function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { enter, release, entered, wait };
}
// Header-only requests prove refusal does not wait for a body. Chunk arrays use actual chunked HTTP.
function wire(server: Awaited<ReturnType<typeof serve>>, chunks?: string[]) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request(server.handle.url + ITEMS, { method: "PUT", headers: {
      authorization: `Bearer ${server.token}`, "content-type": "application/json", "transfer-encoding": "chunked"
    } }, res => {
      const received: Buffer[] = [];
      res.on("data", chunk => received.push(Buffer.from(chunk)));
      res.on("end", () => {
        clearTimeout(timer);
        try { resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(received).toString()) }); }
        catch (error) { reject(error); }
        req.destroy();
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("store waited for an unread request body")), 3_000);
    req.on("error", error => { clearTimeout(timer); reject(error); });
    req.flushHeaders();
    if (chunks !== undefined) { for (const chunk of chunks) req.write(chunk); req.end(); }
  });
}
async function nativeProject(includePolicy: boolean) {
  const dir = path.join(directory, `native-${++sequence}`);
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `export const auth = {
    authenticate: () => (${JSON.stringify(identity())}),
    auth: { store: () => ({ allow: true }) }
    ${includePolicy ? ", storePolicy: ({ principal }) => ({ namespacePrefix: principal.attributes.storeNamespacePrefix })" : ""}
  };`);
  return dir;
}

describe("two-phase store policy", () => {
  it("S2 rejects widening by literal segments including a/b versus a/bc", async () => {
    let ceiling = ["a/b"];
    let returned = ["a/bc"];
    const policy = vi.fn(() => ({ namespacePrefix: returned }));
    const server = await watched({ authenticate: () => identity(ceiling), storePolicy: policy });
    for (const [upper, lower] of [
      [["a/b"], ["a/bc"]], [["a", "b"], ["a", "bc"]], [A, ["tenant"]], [A, B], [A, []]
    ]) {
      ceiling = upper!; returned = lower!;
      expect(await server.call("PUT", ITEMS, put(returned))).toEqual(FORBIDDEN);
    }
    expect(policy).toHaveBeenCalledTimes(5);
    expect(server.storeCalls()).toEqual([]);
  }, 60_000);

  it("S2 permits equal and descendant literal prefixes without rewriting namespaces", async () => {
    let returned = A;
    const server = await serve(undefined, scoped(() => ({ namespacePrefix: returned })));
    expect((await server.call("PUT", ITEMS, put(A))).status).toBe(200);
    returned = [...A, "child"];
    expect((await server.call("PUT", ITEMS, put(returned))).body.namespace).toEqual(returned);
    expect(await server.call("GET", itemUrl(A))).toEqual(NOT_FOUND);
    expect((await server.call("POST", SEARCH, { namespace_prefix: [] })).body.items.map((row: any) => row.namespace)).toEqual([returned]);
  }, 60_000);

  it("S2 rejects thrown rejected and malformed policy results generically before SQLite or provider", async () => {
    const fake = provider();
    let result: unknown;
    let mode = "return";
    const policy = vi.fn(() => {
      if (mode === "throw") throw new Error("synthetic-private-policy-detail");
      if (mode === "reject") return Promise.reject(new Error("synthetic-private-policy-detail"));
      return result;
    });
    const server = await watched({ ...scoped(policy as Policy), memoryStore: { embedder: fake.embedder } });
    const invalid = [undefined, null, true, {}, { allow: true }, { namespacePrefix: null }, { namespacePrefix: "tenant/a" },
      { namespacePrefix: [] }, { namespacePrefix: ["*"] }, { namespacePrefix: [""] }, { namespacePrefix: [1] },
      { namespacePrefix: Array(9).fill("a") }, { namespacePrefix: ["é".repeat(65)] }];
    for (result of invalid) expect(await server.call("POST", SEARCH, { namespace_prefix: [], query: "q" })).toEqual(FORBIDDEN);
    for (mode of ["throw", "reject"]) expect(await server.call("PUT", ITEMS, put(A))).toEqual(FORBIDDEN);
    expect(policy).toHaveBeenCalledTimes(invalid.length + 2);
    expect(server.storeCalls()).toEqual([]);
    expect(fake.calls).toEqual([]);
  }, 60_000);

  it("S2 CONTROL caps chunked malformed UTF8 bytes before JSON parse policy and SQLite", async () => {
    const policy = vi.fn(() => ({ namespacePrefix: A }));
    const fake = provider();
    const server = await watched({ ...scoped(policy), memoryStore: { embedder: fake.embedder } });
    const answer = await wire(server, ["{", "é".repeat(16_384), "é".repeat(16_384)]);
    expect(answer.status).toBe(413);
    expect(answer.body.error.code).toBe("body_too_large");
    expect(policy).not.toHaveBeenCalled();
    expect(server.storeCalls()).toEqual([]);
    expect(fake.calls).toEqual([]);
  }, 60_000);

  it("S2 CONTROL coarse denial answers before any body arrives and invokes the gate once", async () => {
    const policy = vi.fn(() => ({ namespacePrefix: A }));
    const gate = vi.fn(() => ({ allow: false as const, status: 403 as const, reason: "Store access refused." }));
    const server = await watched({ ...scoped(policy), auth: { store: gate } });
    expect(await wire(server)).toEqual(FORBIDDEN);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(policy).not.toHaveBeenCalled();
    expect(server.storeCalls()).toEqual([]);
  }, 60_000);

  it("S2 validates the trusted ceiling before reading even an unfinished body", async () => {
    let prefix: unknown;
    const policy = vi.fn(() => ({ namespacePrefix: A }));
    const gate = vi.fn(() => ({ allow: true as const }));
    const server = await watched({ authenticate: () => prefix === undefined
      ? { kind: "user", id: "alice" } : identity(prefix), storePolicy: policy, auth: { store: gate } });
    for (prefix of [undefined, null, [], "tenant/a", ["*"], [""], [3], Array(9).fill("a"), ["é".repeat(65)]]) {
      expect(await wire(server)).toEqual(FORBIDDEN);
    }
    expect(gate).toHaveBeenCalledTimes(9);
    expect(policy).not.toHaveBeenCalled();
    expect(server.storeCalls()).toEqual([]);
  }, 60_000);

  it("S2 requires a user ceiling even when a valid deployment bearer is supplied", async () => {
    const policy = vi.fn(() => ({ namespacePrefix: A }));
    const server = await watched({ storePolicy: policy });
    expect(await wire(server)).toEqual(FORBIDDEN);
    expect(policy).not.toHaveBeenCalled();
    expect(server.storeCalls()).toEqual([]);
  }, 60_000);

  it("S2 calls the coarse gate and payload policy once for each of all five operations", async () => {
    const coarse: ServeAuthRequest[] = [];
    const seen: PolicyRequest[] = [];
    const server = await serve(undefined, { ...scoped(request => { seen.push(structuredClone(request)); return { namespacePrefix: A }; }),
      auth: { store: request => { coarse.push(request); return { allow: true }; } } });
    const payload = put(A, "row", { principal: "forged", storeNamespacePrefix: B });
    const cases = [
      { method: "PUT", route: ITEMS, payload, value: payload, operationId: "putStoreItem", action: "update" },
      { method: "GET", route: itemUrl(A), payload: undefined, value: { namespace: A, key: "row" }, operationId: "getStoreItem", action: "read" },
      { method: "POST", route: SEARCH, payload: { namespace_prefix: [] }, value: { namespace_prefix: [] }, operationId: "searchStoreItems", action: "search" },
      { method: "POST", route: NAMESPACES, payload: {}, value: {}, operationId: "listStoreNamespaces", action: "search" },
      { method: "DELETE", route: itemUrl(A), payload: undefined, value: { namespace: A, key: "row" }, operationId: "deleteStoreItem", action: "delete" }
    ];
    for (const entry of cases) {
      expect((await server.call(entry.method, entry.route, entry.payload, { "x-store-namespace-prefix": JSON.stringify(B), "x-user-id": "mallory" })).status).toBe(200);
    }
    expect(coarse).toHaveLength(5);
    expect(seen).toEqual(cases.map(entry => ({ principal: identity(), value: entry.value,
      operation: { operationId: entry.operationId, resource: "store", action: entry.action, method: entry.method, pathname: entry.route.split("?")[0] } })));
    expect(coarse.map(entry => entry.principal)).toEqual(cases.map(() => identity()));
  }, 60_000);

  it("S2 foreign GET matches absent and root refusals without refreshing TTL", async () => {
    const time = { now: 1_000 };
    const storePath = await seeded(time);
    time.now = 2_000;
    const server = await serve(storePath, scoped(), time);
    for (const namespace of [B, [], ["tenant", "unknown"]]) {
      expect(await server.call("GET", itemUrl(namespace, "row", true))).toEqual(NOT_FOUND);
    }
    await server.close();
    const unscoped = await serve(storePath, {}, time);
    expect((await unscoped.call("GET", itemUrl(B))).body.expiresAt).toBe(3_000);
    time.now = 3_000;
    expect((await unscoped.call("GET", itemUrl(B))).status).toBe(404);
  }, 60_000);

  it("S2 foreign PUT cannot create overwrite or reinterpret an absolute namespace", async () => {
    const storePath = await seeded();
    const server = await serve(storePath, scoped());
    for (const key of ["row", "new"]) expect(await server.call("PUT", ITEMS, put(B, key, { text: "changed" }))).toEqual(NOT_FOUND);
    expect(await server.call("PUT", ITEMS, put([], "new"))).toEqual(NOT_FOUND);
    await server.close();
    const unscoped = await serve(storePath);
    expect((await unscoped.call("GET", itemUrl(B))).body.value).toEqual({ text: "original" });
    expect((await unscoped.call("GET", itemUrl(B, "new"))).status).toBe(404);
    expect((await unscoped.call("GET", itemUrl([...A, ...B], "new"))).status).toBe(404);
  }, 60_000);

  it("S2 foreign DELETE returns identical present and absent 404s and preserves the row", async () => {
    const storePath = await seeded();
    const server = await serve(storePath, scoped());
    expect(await server.call("DELETE", itemUrl(B))).toEqual(NOT_FOUND);
    expect(await server.call("DELETE", itemUrl(B, "absent"))).toEqual(NOT_FOUND);
    await server.close();
    const unscoped = await serve(storePath);
    expect((await unscoped.call("GET", itemUrl(B))).body.value).toEqual({ text: "original" });
  }, 60_000);

  it("S2 scopes semantic candidates before embedding ranking pagination and TTL refresh", async () => {
    const time = { now: 1_000 };
    const seed = await serve(undefined, {}, time);
    for (const [namespace, key, text, enabled] of [[B, "0-foreign", "FOREIGN", true], [A, "a", "owned-a", true],
      [A, "b", "owned-b", true], [A, "filtered", "filtered-out", false]] as const) {
      expect((await seed.call("PUT", ITEMS, { namespace, key, value: { text, private: "not-indexed", enabled }, index: ["text"], ttlSeconds: 2 })).status).toBe(200);
    }
    await seed.close();
    time.now = 2_000;
    const fake = provider();
    const server = await serve(seed.storePath, { ...scoped(), memoryStore: { embedder: fake.embedder } }, time);
    const result = await server.call("POST", SEARCH, { namespace_prefix: [], filter: { enabled: true }, query: "q", offset: 1, limit: 1, refresh_ttl: true });
    expect(result.status).toBe(200);
    expect(result.body.items).toMatchObject([{ namespace: A, key: "b", expiresAt: 4_000 }]);
    expect(result.body.items).toHaveLength(1);
    expect(fake.documents).toEqual(["owned-a", "owned-b"]);
    await server.close();
    const unscoped = await serve(seed.storePath, {}, time);
    for (const [namespace, key] of [[B, "0-foreign"], [A, "a"], [A, "filtered"]] as const) {
      expect((await unscoped.call("GET", itemUrl([...namespace], key))).body.expiresAt).toBe(3_000);
    }
  }, 60_000);

  it("S2 broad search never parses foreign row values from SQLite candidates", async () => {
    const storePath = await seeded();
    const db = await StudioDevStore.open({ location: storePath });
    try { db.sqlite.prepare("UPDATE serve_memory_items SET value=? WHERE namespace=?").run("{foreign-unparseable", JSON.stringify(B)); }
    finally { db.close(); }
    const server = await serve(storePath, scoped());
    const result = await server.call("POST", SEARCH, { namespace_prefix: [] });
    expect(result.status).toBe(200);
    expect(result.body.items.map((row: any) => row.namespace)).toEqual([A]);
    expect((await server.call("POST", SEARCH, { namespace_prefix: B })).body.items).toEqual([]);
  }, 60_000);

  it("S2 SQLite search and listing results exclude foreign rows before materialization", async () => {
    const storePath = await seeded();
    const opened = vi.spyOn(StudioDevStore, "open");
    const server = await serve(storePath, scoped());
    const store = await opened.mock.results[opened.mock.results.length - 1]!.value as StudioDevStore;
    opened.mockRestore();
    const prepare = store.sqlite.prepare.bind(store.sqlite);
    const materialized: Array<{ namespace?: unknown }> = [];
    // Observe real SQL result rows, not a replacement store or a fake authorization layer.
    vi.spyOn(store.sqlite, "prepare").mockImplementation((...args) => {
      const statement = prepare(...args);
      if (/\bSELECT\b/i.test(String(args[0])) && String(args[0]).includes("serve_memory_items")) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...parameters) => {
          const rows = all(...parameters);
          materialized.push(...rows as Array<{ namespace?: unknown }>);
          return rows;
        });
      }
      return statement;
    });
    for (const route of [SEARCH, NAMESPACES]) {
      materialized.length = 0;
      expect((await server.call("POST", route, route === SEARCH ? { namespace_prefix: [] } : {})).status).toBe(200);
      expect(materialized.length).toBeGreaterThan(0);
      expect(materialized.map(row => row.namespace)).toEqual([JSON.stringify(A)]);
    }
  }, 60_000);

  it("S2 policy receives a payload snapshot and cannot mutate the stored request", async () => {
    const policy = vi.fn(({ value, operation }: PolicyRequest) => {
      if (operation.operationId === "putStoreItem") {
        try { (value.namespace as string[]).splice(0, 2, ...B); } catch { /* Frozen snapshots are valid. */ }
        try { (value.value as Record<string, unknown>).text = "policy mutation"; } catch { /* Frozen snapshots are valid. */ }
      }
      return { namespacePrefix: A };
    });
    const server = await serve(undefined, scoped(policy));
    const saved = await server.call("PUT", ITEMS, put(A));
    expect(saved.status).toBe(200);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(saved.body).toMatchObject({ namespace: A, value: { text: "original" } });
    expect((await server.call("GET", itemUrl(A))).body.value).toEqual({ text: "original" });
    expect(await server.call("GET", itemUrl(B))).toEqual(NOT_FOUND);
  }, 60_000);

  it("S2 namespace listing intersects empty wildcard suffix depth and paged requests", async () => {
    const seed = await serve();
    for (const namespace of [[...B, "0", "leaf"], [...A, "x", "leaf"], [...A, "y", "leaf"], [...A, "z", "other"], []]) {
      expect((await seed.call("PUT", ITEMS, put(namespace))).status).toBe(200);
    }
    await seed.close();
    const server = await serve(seed.storePath, scoped());
    expect((await server.call("POST", NAMESPACES, {})).body).toEqual([[...A, "x", "leaf"], [...A, "y", "leaf"], [...A, "z", "other"]]);
    expect((await server.call("POST", NAMESPACES, { prefix: ["tenant", "*"], suffix: ["leaf"], max_depth: 3, offset: 1, limit: 1 })).body).toEqual([[...A, "y"]]);
    expect((await server.call("POST", NAMESPACES, { prefix: [], suffix: ["*", "leaf"], max_depth: 2 })).body).toEqual([A]);
    expect((await server.call("POST", NAMESPACES, { prefix: B })).body).toEqual([]);
    expect((await server.call("POST", SEARCH, { namespace_prefix: [] })).body.items).toHaveLength(3);
    expect(await server.call("GET", itemUrl([]))).toEqual(NOT_FOUND);
  }, 60_000);

  it("S2 concurrent users keep separate scopes when policies complete in reverse order", async () => {
    const storePath = await seeded();
    const gate = barrier();
    const completed: string[] = [];
    const server = await serve(storePath, { authenticate: ({ headers }) => headers["x-fixture-user"] === "bob" ? identity(B, "bob") : identity(),
      storePolicy: async ({ principal }) => {
        if (principal.kind !== "user") throw new Error("unexpected token");
        if (principal.id === "alice") { gate.enter(); await gate.wait; }
        completed.push(principal.id);
        return { namespacePrefix: principal.attributes!.storeNamespacePrefix as string[] };
      } });
    const first = server.call("POST", SEARCH, { namespace_prefix: [] });
    try {
      expect(await Promise.race([gate.entered.then(() => true), first.then(() => false)])).toBe(true);
      const second = await server.call("POST", SEARCH, { namespace_prefix: [] }, { "x-fixture-user": "bob" });
      expect(second.body.items.map((row: any) => row.namespace)).toEqual([B]);
    } finally { gate.release(); await first; }
    expect((await first).body.items.map((row: any) => row.namespace)).toEqual([A]);
    expect(completed).toEqual(["bob", "alice"]);
  }, 60_000);

  it("S2 principal attribute mutation cannot widen the copied pre-body ceiling", async () => {
    const server = await watched(scoped(async ({ principal }) => {
      if (principal.kind === "user") {
        try { (principal.attributes!.storeNamespacePrefix as string[]).splice(0, 2, ...B); } catch { /* Frozen copies are also valid. */ }
      }
      await Promise.resolve();
      return { namespacePrefix: B };
    }));
    expect(await server.call("PUT", ITEMS, put(B))).toEqual(FORBIDDEN);
    expect(server.storeCalls()).toEqual([]);
  }, 60_000);

  it("S2 returned prefix mutation during awaited provider work cannot change visibility or TTL", async () => {
    const time = { now: 1_000 };
    const storePath = await seeded(time);
    time.now = 2_000;
    const gate = barrier();
    const returned = [...A];
    const fake = provider(async () => { gate.enter(); await gate.wait; });
    const server = await serve(storePath, { ...scoped(() => ({ namespacePrefix: returned })), memoryStore: { embedder: fake.embedder } }, time);
    const pending = server.call("POST", SEARCH, { namespace_prefix: [], query: "q", refresh_ttl: true });
    try {
      expect(await Promise.race([gate.entered.then(() => true), pending.then(() => false)])).toBe(true);
      try { returned.splice(0, returned.length); } catch { /* Freezing is safe too. */ }
    } finally { gate.release(); await pending; }
    expect((await pending).body.items.map((row: any) => row.namespace)).toEqual([A]);
    expect(fake.documents).toHaveLength(1);
    await server.close();
    const unscoped = await serve(storePath, {}, time);
    expect((await unscoped.call("GET", itemUrl(B))).body.expiresAt).toBe(3_000);
  }, 60_000);

  it("S2 CONTROL absent policy preserves token principal root rows and all five operations", async () => {
    const seen: ServeAuthRequest[] = [];
    const server = await serve(undefined, { auth: { store: request => { seen.push(request); return { allow: true }; } } });
    const saved = await server.call("PUT", ITEMS, put([]));
    expect(saved.status).toBe(200);
    expect(await server.call("GET", itemUrl([]))).toEqual(saved);
    const search = await server.call("POST", SEARCH, { namespace: [] });
    expect(search.body).toEqual({ mode: "list", items: [{ ...saved.body, score: null }] });
    expect(await server.call("POST", NAMESPACES, {})).toEqual({ status: 200, body: [[]] });
    expect(await server.call("DELETE", itemUrl([]))).toEqual({ status: 200, body: { deleted: true } });
    expect(seen).toHaveLength(5);
    expect(seen.map(request => request.principal)).toEqual(Array(5).fill({ kind: "token" }));
  }, 60_000);

  it("S2 CONTROL absent policy does not require a custom user namespace ceiling", async () => {
    const server = await serve(undefined, { authenticate: () => ({ kind: "user", id: "unscoped" }) });
    expect((await server.call("PUT", ITEMS, put([]))).status).toBe(200);
    expect((await server.call("GET", itemUrl([]))).body.value).toEqual({ text: "original" });
  }, 60_000);

  it("S2 native mjs storePolicy loads alongside S1 authentication and scopes actual HTTP", async () => {
    const storePath = await seeded();
    const projectPath = await nativeProject(true);
    // S1 alone already works on the base; this valid new export must be accepted, not rejected as an unknown field.
    const server = await serve(storePath, { projectPath });
    expect((await server.call("GET", itemUrl(A))).status).toBe(200);
    expect(await server.call("GET", itemUrl(B))).toEqual(NOT_FOUND);
    expect((await server.call("POST", SEARCH, { namespace_prefix: [] })).body.items.map((row: any) => row.namespace)).toEqual([A]);
  }, 60_000);

  it("S2 explicit storePolicy conflicts with otherwise valid native S1 auth before worker startup", async () => {
    // Deliberately omit native storePolicy: the base accepts this module, so unknown-export validation cannot fake the RED.
    const projectPath = await nativeProject(false);
    const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker started before policy conflict"));
    await expect(serve(undefined, { projectPath, storePolicy: () => ({ namespacePrefix: A }) }))
      .rejects.toThrow(/^Invalid project auth configuration$/);
    expect(worker).not.toHaveBeenCalled();
  }, 60_000);

  it.each([false, true])("S2 rejects misplaced nested policy before worker startup when top-level policy is %s", async topLevel => {
    const policy: Policy = () => ({ namespacePrefix: A });
    const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker started before nested policy rejection"));
    const misplaced = { clock: () => 1_000, storePolicy: policy };
    await expect(serve(undefined, { authenticate: () => identity(), memoryStore: misplaced,
      ...(topLevel ? { storePolicy: policy } : {}) })).rejects.toThrow(/^Invalid project auth configuration$/);
    expect(worker).not.toHaveBeenCalled();
  }, 60_000);

  it("S2 rejects an inherited nested policy before worker startup", async () => {
    const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker started before inherited policy rejection"));
    const memoryStore = Object.create({ storePolicy: () => ({ namespacePrefix: A }) }) as NonNullable<AgentServerOptions["memoryStore"]>;
    await expect(startAgentServer({ projectPath: FIXTURE, port: 0, token: mintServeToken(), storePath: location(),
      authenticate: () => identity(), memoryStore })).rejects.toThrow(/^Invalid project auth configuration$/);
    expect(worker).not.toHaveBeenCalled();
  }, 60_000);

  it("S2 refuses inherited policy prefixes before SQLite access", async () => {
    const server = await watched(scoped(() => Object.create({ namespacePrefix: A }) as { namespacePrefix: string[] }));
    expect(await server.call("POST", SEARCH, { namespace_prefix: [] })).toEqual(FORBIDDEN);
    expect(server.storeCalls()).toEqual([]);
  }, 60_000);
});
