// Behavioral RED: imports exist at base; the unconfigured route answers 404.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const ROOT = "/v1/memories";
let directory: string;
let sequence = 0;
const handles = new Set<AgentServerHandle>();
beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-mem0-")); });
afterEach(async () => { vi.restoreAllMocks(); for (const handle of handles) await handle.close(); handles.clear(); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });
// Structural extension compiles at base, before the new optional host store exists.
type Options = Partial<AgentServerOptions> & { omegaMemoryStore?: MemoryStore | undefined };
async function serve(extra: Options = {}) {
  const store = extra.omegaMemoryStore ?? new InMemoryMemoryStore({ tenancy: "multi-tenant" });
  const token = mintServeToken();
  const storePath = extra.storePath ?? path.join(directory, `store-${++sequence}.sqlite`);
  const options = { projectPath: FIXTURE, port: 0, token, storePath,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, omegaMemoryStore: store, ...extra };
  const handle = await startAgentServer(options);
  handles.add(handle);
  return {
    store, storePath, handle,
    async close() { await handle.close(); handles.delete(handle); },
    async call(method: string, route = ROOT, body?: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(handle.url + route, { method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    }
  };
}
type Server = Awaited<ReturnType<typeof serve>>;
async function add(server: Server, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const result = await server.call("POST", ROOT, { text: "green bicycle", user_id: "alice", ...body }, headers);
  expect(result.status).toBe(200);
  expect(result.body.results).toHaveLength(1);
  return result.body.results[0].id as string;
}
const users: Options = {
  authenticate: ({ headers }) => {
    const id = headers["x-fixture-user"] ?? "alice";
    return id === "alice" || id === "bob" ? { kind: "user", id, attributes: { storeNamespacePrefix: ["tenant", id] } } : null;
  },
  storePolicy: ({ principal }) => ({ namespacePrefix: Object.getOwnPropertyDescriptor(
    Object.getOwnPropertyDescriptor(principal, "attributes")?.value ?? {}, "storeNamespacePrefix")?.value as string[] })
};
const bob = { "x-fixture-user": "bob" };

// Every case in this describe must be RED at base; each first requires an admitted new route.
describe("Mem0 memory routes RED", () => {
  it("POST memories stores text and returns an ADD result", async () => {
    const server = await serve();
    const result = await server.call("POST", ROOT, { text: "green bicycle", user_id: "alice", metadata: { source: "chat" } });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ results: [{ id: expect.any(String), memory: "green bicycle", event: "ADD" }] });
    const records = await server.store.list(undefined, { allTenants: true });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ content: "green bicycle", scope: "user", ownerId: "alice" });
  });

  it("POST memories accepts messages and maps user agent and run scopes", async () => {
    const server = await serve();
    for (const [fields, expected] of [
      [{ user_id: "alice" }, { scope: "user", ownerId: "alice" }],
      [{ agent_id: "helper" }, { scope: "agent", agentId: "helper" }],
      [{ run_id: "run-1", user_id: "alice", agent_id: "helper" }, { scope: "session", sessionId: "run-1", ownerId: "alice", agentId: "helper" }]
    ] as const) {
      const result = await server.call("POST", ROOT, { messages: [{ role: "user", content: "green" }, { role: "assistant", content: "bicycle" }], ...fields });
      expect(result.status).toBe(200);
      expect(result.body.results[0].memory).toBe("green\nbicycle");
      expect((await server.store.list(undefined, { allTenants: true })).at(-1)).toMatchObject(expected);
    }
  });

  it("POST search returns ranked memory fields with the requested limit", async () => {
    const server = await serve();
    const id = await add(server, { metadata: { source: "chat" } });
    await add(server, { text: "weather report" });
    const result = await server.call("POST", `${ROOT}/search`, { query: "green bicycle", user_id: "alice", limit: 1 });
    expect(result.status).toBe(200);
    expect(result.body.results).toEqual([{ id, memory: "green bicycle", score: expect.any(Number), metadata: { source: "chat" },
      created_at: expect.any(String), updated_at: expect.any(String) }]);
  });

  it("GET memory retrieves a stable id without repeating scope filters", async () => {
    const server = await serve(users);
    const id = await add(server, { agent_id: "helper", run_id: "run-1", metadata: { nested: { value: 1 } } });
    const result = await server.call("GET", `${ROOT}/${id}`);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ id, memory: "green bicycle", metadata: { nested: { value: 1 } }, created_at: expect.any(String), updated_at: expect.any(String) });
  });

  it("GET memories filters user agent and run ids", async () => {
    const server = await serve();
    const id = await add(server, { agent_id: "helper", run_id: "run-1" });
    await add(server, { run_id: "run-2" });
    await add(server, { user_id: "bob", run_id: "run-1" });
    const result = await server.call("GET", `${ROOT}?user_id=alice&agent_id=helper&run_id=run-1`);
    expect(result.status).toBe(200);
    expect(result.body.results.map((row: any) => row.id)).toEqual([id]);
  });

  it("PUT memory updates content while preserving its public id and creation time", async () => {
    const server = await serve();
    const id = await add(server, { metadata: { source: "chat" } });
    const before = await server.call("GET", `${ROOT}/${id}`);
    const updated = await server.call("PUT", `${ROOT}/${id}`, { text: "blue bicycle" });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({ results: [{ id, memory: "blue bicycle", event: "UPDATE" }] });
    expect((await server.call("GET", `${ROOT}/${id}`)).body).toMatchObject({ id, memory: "blue bicycle", metadata: { source: "chat" }, created_at: before.body.created_at });
    expect(await server.store.list(undefined, { allTenants: true })).toHaveLength(1);
    expect((await server.call("POST", `${ROOT}/search`, { query: "blue bicycle", user_id: "alice" })).body.results[0].id).toBe(id);
  });

  it("DELETE memory removes the id from retrieval and the backing store", async () => {
    const server = await serve();
    const id = await add(server);
    expect(await server.call("DELETE", `${ROOT}/${id}`)).toEqual({ status: 200, body: { deleted: true } });
    expect((await server.call("GET", `${ROOT}/${id}`)).status).toBe(404);
    expect((await server.call("GET", `${ROOT}/${id}/history`)).status).toBe(404);
    expect(await server.store.list(undefined, { allTenants: true })).toEqual([]);
  });

  it("DELETE memories removes only the filtered user's memories", async () => {
    const server = await serve();
    await add(server);
    await add(server, { run_id: "run-1" });
    const kept = await add(server, { user_id: "bob" });
    expect(await server.call("DELETE", `${ROOT}?user_id=alice`)).toEqual({ status: 200, body: { deleted: 2 } });
    expect((await server.call("GET", `${ROOT}?user_id=alice`)).body.results).toEqual([]);
    expect((await server.call("GET", `${ROOT}/${kept}`)).status).toBe(200);
    expect((await server.call("DELETE", ROOT)).status).toBe(400);
  });

  it("GET history retains ADD and UPDATE events across server restart", async () => {
    const first = await serve();
    const id = await add(first);
    expect((await first.call("PUT", `${ROOT}/${id}`, { text: "blue bicycle" })).status).toBe(200);
    const { store, storePath } = first;
    await first.close();
    const second = await serve({ omegaMemoryStore: store, storePath });
    const history = await second.call("GET", `${ROOT}/${id}/history`);
    expect(history.status).toBe(200);
    expect(history.body).toEqual([
      { id: expect.any(String), memory_id: id, event: "ADD", old_memory: null, new_memory: "green bicycle", created_at: expect.any(String) },
      { id: expect.any(String), memory_id: id, event: "UPDATE", old_memory: "green bicycle", new_memory: "blue bicycle", created_at: expect.any(String) }
    ]);
    expect((await second.call("GET", `${ROOT}/${id}`)).body.memory).toBe("blue bicycle");
  });

  it("unauthenticated requests are refused on every memory route", async () => {
    const server = await serve();
    const id = await add(server);
    const calls = vi.spyOn(server.store, "list");
    for (const [method, route, body] of [
      ["POST", ROOT, { text: "x" }], ["POST", `${ROOT}/search`, { query: "x" }],
      ["GET", `${ROOT}/${id}`], ["GET", `${ROOT}?user_id=alice`], ["PUT", `${ROOT}/${id}`, { text: "x" }],
      ["DELETE", `${ROOT}/${id}`], ["DELETE", `${ROOT}?user_id=alice`], ["GET", `${ROOT}/${id}/history`]
    ] as const) expect((await server.call(method, route, body, { authorization: "" })).status).toBe(401);
    expect(calls).not.toHaveBeenCalled();
    expect((await server.call("GET", `${ROOT}/${id}`, undefined, { origin: "https://untrusted.invalid" })).status).toBe(403);
  });

  it("user A cannot read search update delete or impersonate user B", async () => {
    const server = await serve(users);
    const aliceId = await add(server);
    const bobId = await add(server, { user_id: "bob", text: "private bicycle" }, bob);
    for (const route of [`${ROOT}/${bobId}`, `${ROOT}/${bobId}/history`, `${ROOT}?user_id=bob`]) {
      expect((await server.call("GET", route)).status).toBe(404);
    }
    expect((await server.call("PUT", `${ROOT}/${bobId}`, { text: "wrong" })).status).toBe(404);
    expect((await server.call("DELETE", `${ROOT}/${bobId}`)).status).toBe(404);
    expect((await server.call("DELETE", `${ROOT}?user_id=bob`)).status).toBe(404);
    expect((await server.call("POST", ROOT, { text: "wrong", user_id: "bob" })).status).toBe(404);
    expect((await server.call("POST", `${ROOT}/search`, { query: "bicycle", user_id: "bob" })).status).toBe(404);
    expect((await server.call("POST", `${ROOT}/search`, { query: "bicycle" })).body.results.map((row: any) => row.id)).toEqual([aliceId]);
    expect((await server.call("GET", `${ROOT}/${bobId}`, undefined, bob)).body.memory).toBe("private bicycle");
  });

  it("search groups one principal's memories once whether or not the request named its user_id", async () => {
    const server = await serve(users);
    const named = await add(server, { agent_id: "planner", text: "green bicycle" });
    const unnamed = await add(server, { user_id: undefined, agent_id: "planner", text: "green bicycle tour" });
    const search = vi.spyOn(server.store, "search");
    const result = await server.call("POST", `${ROOT}/search`, { query: "bicycle", agent_id: "planner" });
    expect(result.status).toBe(200);
    expect(result.body.results.map((row: any) => row.id).sort()).toEqual([named, unnamed].sort());
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("unknown ids return JSON 404 for read update delete and history", async () => {
    const server = await serve();
    await add(server);
    for (const [method, suffix, body] of [["GET", ""], ["PUT", "", { text: "x" }], ["DELETE", ""], ["GET", "/history"]] as const) {
      const result = await server.call(method, `${ROOT}/unknown${suffix}`, body);
      expect(result.status).toBe(404);
      expect(result.body.error.code).toBe("not_found");
    }
  });

  it("store action denials precede parsing and every backing-store side effect", async () => {
    let deny = false;
    const asked: string[] = [];
    const server = await serve({ ...users, auth: { store: request => {
      asked.push(request.operationId);
      return deny ? { allow: false, status: request.action === "delete" ? 404 : 403, reason: "private reason" } : { allow: true };
    } } });
    const id = await add(server);
    asked.length = 0;
    const spies = [vi.spyOn(server.store, "list"), vi.spyOn(server.store, "search"), vi.spyOn(server.store, "put"), vi.spyOn(server.store, "delete")];
    deny = true;
    for (const [method, route, body] of [
      ["POST", ROOT, "{"], ["POST", `${ROOT}/search`, "{"], ["GET", `${ROOT}/${id}`], ["GET", ROOT],
      ["PUT", `${ROOT}/${id}`, "{"], ["DELETE", `${ROOT}/${id}`], ["DELETE", `${ROOT}?user_id=alice`], ["GET", `${ROOT}/${id}/history`]
    ] as const) expect((await server.call(method, route, body)).status).toBe(method === "DELETE" ? 404 : 403);
    expect(asked).toEqual(["putStoreItem", "searchStoreItems", "getStoreItem", "searchStoreItems", "putStoreItem", "deleteStoreItem", "deleteStoreItem", "getStoreItem"]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("store policy applies to every route and cannot widen the identity ceiling", async () => {
    let prefix = ["tenant", "alice", "one"];
    let policyCalls = 0;
    const server = await serve({ ...users, storePolicy: () => { policyCalls++; return { namespacePrefix: prefix }; } });
    const id = await add(server);
    prefix = ["tenant", "alice", "two"];
    expect((await server.call("GET", `${ROOT}/${id}`)).status).toBe(404);
    expect((await server.call("POST", `${ROOT}/search`, { query: "bicycle" })).body.results).toEqual([]);
    prefix = ["tenant", "alice"];
    expect((await server.call("GET", `${ROOT}/${id}`)).status).toBe(200);
    prefix = ["tenant", "bob"];
    const before = policyCalls;
    for (const [method, route, body] of [
      ["POST", ROOT, { text: "x" }], ["POST", `${ROOT}/search`, { query: "x" }], ["GET", `${ROOT}/${id}`], ["GET", ROOT],
      ["PUT", `${ROOT}/${id}`, { text: "x" }], ["DELETE", `${ROOT}/${id}`], ["DELETE", `${ROOT}?user_id=alice`], ["GET", `${ROOT}/${id}/history`]
    ] as const) expect((await server.call(method, route, body)).status).toBe(403);
    expect(policyCalls - before).toBe(8);
  });

  it("invalid bodies fields duplicates and oversized payloads use store JSON errors", async () => {
    const server = await serve();
    const id = await add(server);
    for (const body of ["{", [], null, {}, { text: "" }, { text: "x", messages: [] }, { messages: [] },
      { messages: [{ role: "user", content: 1 }] }, { text: "x", metadata: [] }, { text: "x", user_id: 1 }, { text: "x", extra: true }]) {
      const result = await server.call("POST", ROOT, body);
      expect(result.status).toBe(400);
      expect(result.body.error.code).toBe("invalid_request");
    }
    expect((await server.call("POST", `${ROOT}/search`, { query: "x", limit: 0 })).status).toBe(400);
    expect((await server.call("GET", `${ROOT}?user_id=alice&user_id=bob`)).status).toBe(400);
    expect((await server.call("PUT", `${ROOT}/${id}`, { messages: [{ content: "x" }] })).status).toBe(400);
    expect((await server.call("POST", ROOT, { text: "x".repeat(65_536) })).status).toBe(413);
    expect((await server.call("PATCH", `${ROOT}/${id}`, {})).status).toBe(405);
  });

  it("concurrent updates retain ordered history without duplicate live records", async () => {
    const server = await serve();
    const id = await add(server);
    const updates = await Promise.all(["one", "two", "three"].map(text => server.call("PUT", `${ROOT}/${id}`, { text })));
    expect(updates.map(row => row.status)).toEqual([200, 200, 200]);
    const history = (await server.call("GET", `${ROOT}/${id}/history`)).body;
    expect(history).toHaveLength(4);
    for (let index = 1; index < history.length; index++) expect(history[index].old_memory).toBe(history[index - 1].new_memory);
    expect(await server.store.list(undefined, { allTenants: true })).toHaveLength(1);
  });

  it("failed replacement preserves the previous memory and history", async () => {
    const server = await serve();
    const id = await add(server);
    vi.spyOn(server.store, "put").mockRejectedValueOnce(new Error("synthetic private store error"));
    const result = await server.call("PUT", `${ROOT}/${id}`, { text: "wrong" });
    expect(result.status).toBe(500);
    expect(JSON.stringify(result.body)).not.toContain("synthetic private");
    expect((await server.call("GET", `${ROOT}/${id}`)).body.memory).toBe("green bicycle");
    expect((await server.call("GET", `${ROOT}/${id}/history`)).body).toHaveLength(1);
  });
});

it("does not mount Mem0 routes without an explicitly configured Omega store", async () => {
  const server = await serve({ omegaMemoryStore: undefined });
  expect((await server.call("POST", ROOT, { text: "x", user_id: "alice" })).status).toBe(404);
});

// RED2 runs against the assembled r1 implementation, not an absent route/import.
// Observe the real SQLite index, as in store-policy.test.ts; do not replace it with a fake.
async function watchedMemories(extra: Options) {
  const opened = vi.spyOn(StudioDevStore, "open");
  const server = await serve(extra);
  const devStore = await opened.mock.results.at(-1)!.value as StudioDevStore;
  opened.mockRestore();
  const prepare = vi.spyOn(devStore.sqlite, "prepare"), exec = vi.spyOn(devStore.sqlite, "exec");
  const backing = [vi.spyOn(server.store, "list"), vi.spyOn(server.store, "search"),
    vi.spyOn(server.store, "put"), vi.spyOn(server.store, "delete")];
  return { ...server, backing, indexCalls: () => [...prepare.mock.calls, ...exec.mock.calls]
    .filter(args => String(args[0]).includes("serve_mem0_items")) };
}
async function rankedRows(server: Server, ids: readonly string[], scores: readonly number[]) {
  const records = await server.store.list(undefined, { allTenants: true });
  return ids.map((id, index) => {
    const record = records.find(row => row.tags.includes(id));
    if (record === undefined || scores[index] === undefined) throw new Error("Missing ranking fixture");
    return { record, score: scores[index]! };
  });
}

describe("Mem0 memory routes RED2", () => {
  it.each([
    { label: "allow", denial: undefined, status: 400 },
    { label: "deny-403", denial: 403, status: 403 },
    { label: "deny-404", denial: 404, status: 404 }
  ] as const)("P5B-F1 $label gates malformed and oversized ids before parsing", async ({ denial, status }) => {
    const asked: Array<{ operationId: string; action: string }> = [];
    const policy = vi.fn(() => ({ namespacePrefix: ["tenant", "alice"] }));
    const server = await watchedMemories({ ...users, storePolicy: policy, auth: { store: request => {
      asked.push({ operationId: request.operationId, action: request.action });
      return denial === undefined ? { allow: true } : { allow: false, status: denial, reason: "private fixture reason" };
    } } });
    const expected: typeof asked = [];
    for (const id of ["%ZZ", "x".repeat(257)]) {
      for (const [method, suffix, operationId, action] of [
        ["GET", "", "getStoreItem", "read"], ["PUT", "", "putStoreItem", "update"],
        ["DELETE", "", "deleteStoreItem", "delete"], ["GET", "/history", "getStoreItem", "read"]
      ] as const) {
        const answer = await server.call(method, `${ROOT}/${id}${suffix}`, method === "PUT" ? { text: "replacement" } : undefined);
        expect(answer.status).toBe(status);
        expect(answer.body.error.code).toBe(status === 400 ? "invalid_request" : status === 404 ? "not_found" : "forbidden");
        if (denial !== undefined) expect(answer.body.error.message).toBe("Store access refused.");
        expected.push({ operationId, action });
        expect(asked).toEqual(expected); // Even the allowed 400 control must have invoked the gate once.
      }
    }
    expect(policy).not.toHaveBeenCalled();
    expect(server.indexCalls()).toEqual([]);
    for (const call of server.backing) expect(call).not.toHaveBeenCalled();
  });

  it("P5B-F1 invalid policy ceiling precedes malformed id parsing", async () => {
    const policy = vi.fn(() => ({ namespacePrefix: ["tenant", "alice"] }));
    let gates = 0;
    const server = await watchedMemories({ authenticate: () => ({ kind: "user", id: "alice", attributes: { storeNamespacePrefix: [] } }),
      storePolicy: policy, auth: { store: () => { gates++; return { allow: true }; } } });
    for (const id of ["%ZZ", "x".repeat(257)]) {
      expect(await server.call("GET", `${ROOT}/${id}`)).toEqual({ status: 403,
        body: { error: { code: "forbidden", message: "Store access refused." } } });
    }
    expect(gates).toBe(2);
    expect(policy).not.toHaveBeenCalled();
    expect(server.indexCalls()).toEqual([]);
    for (const call of server.backing) expect(call).not.toHaveBeenCalled();
  });

  it("P5B-F2 preserves a single group's non-monotonic native ranked order and scores", async () => {
    const server = await serve(users);
    const first = await add(server, { text: "anchor record" });
    const second = await add(server, { text: "completion record" });
    const third = await add(server, { text: "coverage record" });
    const native = await rankedRows(server, [third, first, second], [0.2, 0.9, 0.5]);
    const search = vi.spyOn(server.store, "search").mockResolvedValue(native);
    const answer = await server.call("POST", `${ROOT}/search`, { query: "records", user_id: "alice", limit: 3 });
    expect(answer.status).toBe(200);
    expect(answer.body.results.map((row: any) => [row.id, row.score])).toEqual([[third, 0.2], [first, 0.9], [second, 0.5]]);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ ownerId: "alice", text: "records", scopes: ["user"], limit: 3 }));
    expect(native.map(row => row.score)).toEqual([0.2, 0.9, 0.5]);
  });

  it("P5B-F2 CONTROL preserves ordinary score-monotonic native results", async () => {
    const server = await serve(users);
    const first = await add(server, { text: "first ordinary match" });
    const second = await add(server, { text: "second ordinary match" });
    const native = await rankedRows(server, [first, second], [0.9, 0.3]);
    const search = vi.spyOn(server.store, "search").mockResolvedValue(native);
    const answer = await server.call("POST", `${ROOT}/search`, { query: "ordinary", user_id: "alice", limit: 2 });
    expect(answer.status).toBe(200);
    expect(answer.body.results.map((row: any) => [row.id, row.score])).toEqual([[first, 0.9], [second, 0.3]]);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("P5B-F2 concatenates identity groups lexicographically without reordering their native sequences before limiting", async () => {
    const server = await serve(users);
    // Create b before a: merge order must not depend on insertion or numeric score.
    const bFirst = await add(server, { agent_id: "b", text: "b anchor" });
    const bSecond = await add(server, { agent_id: "b", text: "b completion" });
    const aFirst = await add(server, { agent_id: "a", text: "a anchor" });
    const aSecond = await add(server, { agent_id: "a", text: "a completion" });
    const aRows = await rankedRows(server, [aSecond, aFirst], [0.1, 0.7]);
    const bRows = await rankedRows(server, [bSecond, bFirst], [0.8, 0.95]);
    const search = vi.spyOn(server.store, "search").mockImplementation(async query => {
      const agent = Object.getOwnPropertyDescriptor(query, "agentId")?.value;
      if (agent === "a") return aRows;
      if (agent === "b") return bRows;
      throw new Error("Unexpected identity group");
    });
    const expected = [[aSecond, 0.1], [aFirst, 0.7], [bSecond, 0.8], [bFirst, 0.95]];
    for (const limit of [4, 3]) {
      search.mockClear();
      const answer = await server.call("POST", `${ROOT}/search`, { query: "records", user_id: "alice", limit });
      expect(answer.status).toBe(200);
      expect(answer.body.results.map((row: any) => [row.id, row.score])).toEqual(expected.slice(0, limit));
      expect(search).toHaveBeenCalledTimes(2);
      expect(search).toHaveBeenNthCalledWith(1, expect.objectContaining({ ownerId: "alice", agentId: "a", scopes: ["agent"], limit }));
      expect(search).toHaveBeenNthCalledWith(2, expect.objectContaining({ ownerId: "alice", agentId: "b", scopes: ["agent"], limit }));
    }
  });
});

describe("Mem0 memory routes slice 2 RED", () => {
  const search = (server: Server, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    server.call("POST", `${ROOT}/search`, { query: "bicycle", ...body }, headers);
  const backingSpies = (server: Server) => [vi.spyOn(server.store, "list"), vi.spyOn(server.store, "search"),
    vi.spyOn(server.store, "put"), vi.spyOn(server.store, "delete")];

  it("PUT memory updates metadata alone keeping content id and creation time", async () => {
    const server = await serve();
    const id = await add(server, { metadata: { source: "chat", keep: true } });
    const before = await server.call("GET", `${ROOT}/${id}`);
    const updated = await server.call("PUT", `${ROOT}/${id}`, { metadata: { source: "email" } });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({ results: [{ id, memory: "green bicycle", event: "UPDATE" }] });
    const after = await server.call("GET", `${ROOT}/${id}`);
    expect(after.body).toMatchObject({ id, memory: "green bicycle", metadata: { source: "email" }, created_at: before.body.created_at });
    expect(after.body.metadata).toEqual({ source: "email" });
    const records = await server.store.list(undefined, { allTenants: true });
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata).toEqual({ mem0: { source: "email" } });
  });

  it("PUT memory updates text and metadata together and records one UPDATE event", async () => {
    const server = await serve();
    const id = await add(server, { metadata: { source: "chat" } });
    const updated = await server.call("PUT", `${ROOT}/${id}`, { text: "blue bicycle", metadata: { source: "email", tier: 2 } });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({ results: [{ id, memory: "blue bicycle", event: "UPDATE" }] });
    expect((await server.call("GET", `${ROOT}/${id}`)).body).toMatchObject({ memory: "blue bicycle", metadata: { source: "email", tier: 2 } });
    const history = (await server.call("GET", `${ROOT}/${id}/history`)).body;
    expect(history.map((row: any) => row.event)).toEqual(["ADD", "UPDATE"]);
    expect(history[1]).toMatchObject({ old_memory: "green bicycle", new_memory: "blue bicycle" });
  });

  it("GET memories pages with page and page_size and reports count in insertion order", async () => {
    const server = await serve();
    const ids: string[] = [];
    for (const label of ["one", "two", "three", "four", "five"]) ids.push(await add(server, { text: `memory ${label}` }));
    const page = await server.call("GET", `${ROOT}?user_id=alice&page=2&page_size=2`);
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ count: 5, page: 2, page_size: 2 });
    expect(page.body.results.map((row: any) => row.id)).toEqual([ids[2], ids[3]]);
    const last = await server.call("GET", `${ROOT}?user_id=alice&page=3&page_size=2`);
    expect(last.body.results.map((row: any) => row.id)).toEqual([ids[4]]);
    const past = await server.call("GET", `${ROOT}?user_id=alice&page=4&page_size=2`);
    expect(past.body).toMatchObject({ count: 5, results: [] });
    const defaults = await server.call("GET", `${ROOT}?user_id=alice&page=1`);
    expect(defaults.body).toMatchObject({ count: 5, page: 1, page_size: 100 });
    expect(defaults.body.results.map((row: any) => row.id)).toEqual(ids);
  });

  it("GET memories without paging returns every result and a count", async () => {
    const server = await serve();
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) ids.push(await add(server, { text: `memory ${index}` }));
    const result = await server.call("GET", `${ROOT}?user_id=alice`);
    expect(result.status).toBe(200);
    expect(result.body.count).toBe(3);
    expect(Object.keys(result.body).sort()).toEqual(["count", "results"]);
    expect(result.body.results.map((row: any) => row.id)).toEqual(ids);
  });

  it("GET memories accepts page 1 then refuses zero negative non-integer and oversized page values", async () => {
    const server = await serve();
    await add(server);
    const ok = await server.call("GET", `${ROOT}?page=1&page_size=2`);
    expect(ok.status).toBe(200);
    expect(ok.body.count).toBe(1);
    expect((await server.call("GET", `${ROOT}?page_size=1000`)).status).toBe(200);
    const spies = backingSpies(server);
    for (const query of ["page=0", "page=-1", "page=1.5", "page=abc", "page=", "page=01", "page=12345678", "page_size=0", "page_size=-3",
      "page_size=2.5", "page_size=1001", "page_size=x", "page=%201"]) {
      const result = await server.call("GET", `${ROOT}?${query}`);
      expect([query, result.status]).toEqual([query, 400]);
      expect(result.body.error.code).toBe("invalid_request");
    }
    expect((await server.call("DELETE", `${ROOT}?user_id=alice&page=1`)).status).toBe(400);
    expect((await server.call("GET", `${ROOT}/unknown?page=1`)).status).toBe(400);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("POST search filters by metadata equality before retrieval", async () => {
    const server = await serve();
    const email = await add(server, { text: "green bicycle", metadata: { source: "email", n: 1, ok: true, none: null } });
    const chat = await add(server, { text: "green bicycle tour", metadata: { source: "chat" } });
    const spy = vi.spyOn(server.store, "search");
    const result = await search(server, { filters: { user_id: "alice", metadata: { source: "email", n: 1, ok: true, none: null } } });
    expect(result.status).toBe(200);
    expect(result.body.results.map((row: any) => row.id)).toEqual([email]);
    expect(spy).toHaveBeenCalledTimes(1);
    const tags = (spy.mock.calls[0]![0] as { tags: string[] }).tags;
    expect(tags).toContain(email);
    expect(tags).not.toContain(chat);
    const combined = await search(server, { filters: { AND: [{ user_id: "alice" }, { metadata: { source: "chat" } }] } });
    expect(combined.status).toBe(200);
    expect(combined.body.results.map((row: any) => row.id)).toEqual([chat]);
  });

  it("POST search with filters matching nothing makes no backing search call", async () => {
    const server = await serve();
    await add(server, { metadata: { source: "chat" } });
    const spy = vi.spyOn(server.store, "search");
    const result = await search(server, { filters: { metadata: { source: "email" } } });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ results: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it("POST search lifts user_id agent_id run_id from filters and a user principal naming another user there gets 404", async () => {
    const server = await serve(users);
    const own = await add(server, { agent_id: "helper", run_id: "run-1" });
    await add(server, { agent_id: "other" });
    const own1 = await search(server, { filters: { user_id: "alice", agent_id: "helper", run_id: "run-1" } });
    expect(own1.status).toBe(200);
    expect(own1.body.results.map((row: any) => row.id)).toEqual([own]);
    const nested = await search(server, { filters: { AND: [{ user_id: "alice" }, { agent_id: "helper" }] } });
    expect(nested.body.results.map((row: any) => row.id)).toEqual([own]);
    const foreign = await search(server, { filters: { user_id: "bob" } });
    expect(foreign.status).toBe(404);
    expect((await search(server, { filters: { AND: [{ user_id: "bob" }] } })).status).toBe(404);
    // Same id named at top level and in filters is accepted when equal.
    expect((await search(server, { user_id: "alice", filters: { user_id: "alice" } })).status).toBe(200);
  });

  it("POST search refuses OR NOT unknown keys, nested metadata values and non-string ids in filters (`{\"in\":[..]}`, array, number) with \"Unsupported memory filter.\" and conflicting ids with \"Conflicting memory identity filter.\" before any store call", async () => {
    const server = await serve();
    await add(server);
    expect((await search(server, { filters: { user_id: "alice" } })).status).toBe(200);
    const spies = backingSpies(server);
    const unsupported = [
      { OR: [{ user_id: "alice" }] }, { NOT: [{ user_id: "alice" }] }, { created_at: "2026-01-01" }, { categories: ["a"] },
      { user_id: { in: ["alice"] } }, { user_id: ["alice"] }, { user_id: 5 }, { user_id: null }, { agent_id: { in: ["a"] } }, { run_id: 1 },
      { metadata: { nested: { a: 1 } } }, { metadata: { list: [1] } }, { metadata: [] }, { metadata: "x" }, { AND: [] }, { AND: "x" },
      { AND: [{ OR: [] }] }, { AND: [{ AND: [{ user_id: "alice" }] }] }, { AND: ["x"] }, { AND: [{ user_id: { in: ["alice"] } }] },
      { AND: Array.from({ length: 33 }, () => ({ user_id: "alice" })) }, [], "x"
    ];
    for (const filters of unsupported) {
      const result = await search(server, { filters });
      expect([JSON.stringify(filters).slice(0, 60), result.status, result.body.error?.message])
        .toEqual([JSON.stringify(filters).slice(0, 60), 400, "Unsupported memory filter."]);
      expect(result.body.error.code).toBe("invalid_request");
    }
    for (const body of [
      { user_id: "alice", filters: { user_id: "bob" } },
      { filters: { user_id: "alice", AND: [{ user_id: "bob" }] } },
      { filters: { AND: [{ agent_id: "a" }, { agent_id: "b" }] } },
      { run_id: "r1", filters: { run_id: "r2" } }
    ]) {
      const result = await search(server, body);
      expect([result.status, result.body.error?.message]).toEqual([400, "Conflicting memory identity filter."]);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("POST search top_k limits results and top_k with limit answers 400", async () => {
    const server = await serve();
    for (const label of ["a", "b", "c"]) await add(server, { text: `green bicycle ${label}` });
    const limited = await search(server, { user_id: "alice", top_k: 2 });
    expect(limited.status).toBe(200);
    expect(limited.body.results).toHaveLength(2);
    const both = await search(server, { user_id: "alice", top_k: 2, limit: 2 });
    expect(both.status).toBe(400);
    expect(both.body.error.code).toBe("invalid_request");
    for (const top_k of [0, 101, 1.5, "2", null]) expect((await search(server, { user_id: "alice", top_k })).status).toBe(400);
  });

  it("POST search threshold drops results scored below it", async () => {
    const server = await serve(users);
    const first = await add(server, { text: "first record" });
    const second = await add(server, { text: "second record" });
    const third = await add(server, { text: "third record" });
    const native = await rankedRows(server, [first, second, third], [5.5, 0.3, 0.1]);
    vi.spyOn(server.store, "search").mockResolvedValue(native);
    const answer = await search(server, { user_id: "alice", threshold: 0.3 });
    expect(answer.status).toBe(200);
    expect(answer.body.results.map((row: any) => [row.id, row.score])).toEqual([[first, 5.5], [second, 0.3]]);
    const high = await search(server, { user_id: "alice", threshold: 5 });
    expect(high.body.results.map((row: any) => row.id)).toEqual([first]);
    const none = await search(server, { user_id: "alice" });
    expect(none.body.results).toHaveLength(3);
    for (const threshold of ["0.3", null, [1], {}]) expect((await search(server, { user_id: "alice", threshold })).status).toBe(400);
  });

  it("PUT memory with neither text nor metadata answers 400 without a store call", async () => {
    const server = await serve();
    const id = await add(server);
    const spies = backingSpies(server);
    for (const body of [{}, { text: undefined }]) {
      const result = await server.call("PUT", `${ROOT}/${id}`, body);
      expect(result.status).toBe(400);
      expect(result.body.error.code).toBe("invalid_request");
    }
    expect((await server.call("PUT", `${ROOT}/${id}`, { metadata: [] })).status).toBe(400);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("store action denial precedes parsing of filters top_k threshold and paging", async () => {
    let deny = false;
    const policy = vi.fn(() => ({ namespacePrefix: ["tenant", "alice"] }));
    const server = await serve({ ...users, storePolicy: policy, auth: { store: request =>
      deny ? { allow: false, status: request.action === "delete" ? 404 : 403, reason: "private reason" } : { allow: true } } });
    const id = await add(server);
    policy.mockClear();
    const spies = backingSpies(server);
    deny = true;
    for (const [method, route, body] of [
      ["POST", `${ROOT}/search`, { query: "x", filters: { OR: [] }, top_k: 0, threshold: "x" }],
      ["POST", `${ROOT}/search`, { query: "x", filters: { user_id: "bob" } }],
      ["GET", `${ROOT}?page=0&page_size=5000`], ["GET", `${ROOT}?page=abc`],
      ["PUT", `${ROOT}/${id}`, { metadata: [] }]
    ] as const) expect((await server.call(method, route, body)).status).toBe(403);
    expect(policy).not.toHaveBeenCalled();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe("DELETE erases a memory", () => {
  const MARK = "zebra drawer";
  const place = async () => await mkdtemp(path.join(directory, "erase-"));
const filesWith = async (folder: string) => {
    const names = (await readdir(folder, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name);
    const texts = await Promise.all(names.map(name => readFile(path.join(folder, name), "latin1")));
    return names.filter((_name, index) => texts[index]!.includes(MARK));
  };

  it.each([["off", { encryption: false as const }], ["on", {}]])("leaves no text of it or of its earlier versions, with encryption %s", async (_name, options) => {
    const folder = await place();
    const store = new FileMemoryStore(path.join(folder, "memory.json"), { tenancy: "multi-tenant", ...options });
    const server = await serve({ omegaMemoryStore: store, storePath: path.join(folder, "store.sqlite") });
    const id = await add(server, { text: `the ${MARK}`, metadata: { note: MARK } });
    const other = await add(server, { text: "a red folder" });
    expect((await server.call("PUT", `${ROOT}/${id}`, { text: `not the ${MARK}` })).status).toBe(200);
    expect((await server.call("GET", `${ROOT}/${id}/history`)).body).toHaveLength(2);
    expect(JSON.stringify(await store.listOperations())).toContain(MARK);
    expect(await server.call("DELETE", `${ROOT}/${id}`)).toEqual({ status: 200, body: { deleted: true } });
    expect(JSON.stringify([await store.list(undefined, { allTenants: true }), await store.listOperations()])).not.toContain(MARK);
    expect((await server.call("DELETE", `${ROOT}/${id}`)).status).toBe(404);
    expect((await server.call("GET", `${ROOT}/${other}`)).body.memory).toBe("a red folder");
    expect(await filesWith(folder)).toEqual([]);
    await server.close();
    expect(await filesWith(folder)).toEqual([]);
  });

  it("is no success while another connection keeps the old rows in the log, does not wait for it, and can be finished", async () => {
    const folder = await place();
    const server = await serve({ storePath: path.join(folder, "store.sqlite") });
    const id = await add(server, { text: `the ${MARK}`, metadata: { note: MARK } });
    const reader = new DatabaseSync(server.storePath);
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM serve_mem0_items").get();
    const started = performance.now();
    expect(await server.call("DELETE", `${ROOT}/${id}`)).toEqual({ status: 200,
      body: { deleted: true, erased: false, unfinished: [{ id, reason: expect.stringContaining("database") }] } });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect((await server.call("GET", `${ROOT}/${id}`)).status).toBe(404);
    expect((await server.call("GET", `${ROOT}?user_id=alice`)).body).toEqual({ count: 0, results: [] });
    reader.exec("COMMIT");
    reader.close();
    expect(await server.call("DELETE", `${ROOT}/${id}`)).toEqual({ status: 200, body: { deleted: true } });
    expect(await filesWith(folder)).toEqual([]);
    expect((await server.call("DELETE", `${ROOT}/${id}`)).status).toBe(404);
  });

  it("says so when the store cannot clean its history, and a later DELETE finishes it", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" }), server = await serve({ omegaMemoryStore: store });
    const id = await add(server, { text: `the ${MARK}` });
    Object.defineProperty(store, "redactMemoryOperations", { value: undefined, configurable: true });
    const unfinished = { deleted: true, erased: false, unfinished: [{ id, reason: expect.any(String) }] };
    expect(await server.call("DELETE", `${ROOT}/${id}`)).toEqual({ status: 200, body: unfinished });
    expect((await server.call("GET", `${ROOT}/${id}`)).status).toBe(404);
    expect(await server.call("DELETE", `${ROOT}?user_id=alice`)).toEqual({ status: 200, body: { ...unfinished, deleted: 1 } });
    delete (store as { redactMemoryOperations?: unknown }).redactMemoryOperations;
    expect(await server.call("DELETE", `${ROOT}/${id}`)).toEqual({ status: 200, body: { deleted: true } });
    expect(JSON.stringify(await store.listOperations())).not.toContain(MARK);
    expect((await server.call("DELETE", `${ROOT}/${id}`)).status).toBe(404);
  });
});
