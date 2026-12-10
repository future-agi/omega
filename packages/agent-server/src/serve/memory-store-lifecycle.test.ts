// Baseline imports only: RED/GREEN execution belongs to the cloud comparison.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MemoryEmbedder } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const ITEMS = "/studio/v1/store/items";
const SEARCH = `${ITEMS}/search`;
const NAMESPACES = "/studio/v1/store/namespaces";
const NS = ["lifecycle"];
const url = (key: string, refresh?: string) => `${ITEMS}?${new URLSearchParams({ namespace: JSON.stringify(NS), key,
  ...(refresh === undefined ? {} : { refresh_ttl: refresh }) })}`;
const iso = (ms: number) => new Date(ms).toISOString();
let directory: string;
let sequence = 0;
const handles: AgentServerHandle[] = [];
beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-store-lifecycle-")); });
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close(); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });
const location = () => path.join(directory, `store-${++sequence}.sqlite`);
async function serve(time: { now: number }, extra: Partial<AgentServerOptions> = {}) {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: location(), ...extra,
    memoryStore: { clock: () => time.now, ...extra.memoryStore } });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(handle.url + route, { method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { call, location: handle.storePath, close: async () => {
    await handle.close();
    handles.splice(handles.indexOf(handle), 1);
  }, put: async (key: string, ttlSeconds?: number | null, value: Record<string, unknown> = { text: "green" }) => {
    const answer = await call("PUT", ITEMS, { namespace: NS, key, value, ttlSeconds });
    expect(answer.status).toBe(200);
    return answer.body;
  } };
}
function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const embedder: MemoryEmbedder = { id: "lifecycle-barrier", embed: () => [1, 0],
    embedMany: async (texts, kind) => {
      if (kind === "document") { enter(); await wait; }
      return texts.map(() => ({ vector: [1, 0] }));
    } };
  return { entered, release, embedder };
}

describe("store S3 lifecycle", () => {
  it("S3 timestamps survive upsert restart delete and expired recreation", async () => {
    const time = { now: 1_000 };
    const first = await serve(time);
    expect(await first.put("row", 2)).toMatchObject({ created_at: iso(1_000), updated_at: iso(1_000) });
    time.now = 1_500;
    expect(await first.put("row", 2)).toMatchObject({ created_at: iso(1_000), updated_at: iso(1_500) });
    await first.close();
    const second = await serve(time, { storePath: first.location });
    expect((await second.call("GET", url("row"))).body).toMatchObject({ created_at: iso(1_000), updated_at: iso(1_500) });
    expect((await second.call("POST", SEARCH, { namespace: NS })).body.items[0])
      .toMatchObject({ created_at: iso(1_000), updated_at: iso(1_500) });
    expect((await second.call("DELETE", url("row"))).status).toBe(200);
    time.now = 2_000;
    expect(await second.put("row", 1)).toMatchObject({ created_at: iso(2_000), updated_at: iso(2_000) });
    time.now = 3_000;
    expect((await second.call("GET", url("row", "true"))).status).toBe(404);
    expect(await second.put("row")).toMatchObject({ created_at: iso(3_000), updated_at: iso(3_000), expiresAt: null });
  });

  it("S3 migrates four-column rows without inventing timestamps or TTL duration", async () => {
    const storePath = location();
    const old = await StudioDevStore.open({ location: storePath });
    try {
      old.sqlite.exec("CREATE TABLE serve_memory_items (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY(namespace, key))");
      for (const key of ["live", "expired"]) old.sqlite.prepare("INSERT INTO serve_memory_items VALUES (?, ?, ?, ?)")
        .run(JSON.stringify(NS), key, JSON.stringify({ text: "legacy" }), key === "live" ? 5_000 : 1_000);
    } finally { old.close(); }
    const time = { now: 1_000 };
    const first = await serve(time, { storePath });
    const got = await first.call("GET", url("live", "true"));
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ created_at: null, updated_at: null, expiresAt: 5_000 });
    expect((await first.call("POST", SEARCH, { namespace: NS, refresh_ttl: true })).body.items)
      .toMatchObject([{ key: "live", created_at: null, updated_at: null, expiresAt: 5_000 }]);
    await first.close();
    time.now = 2_000;
    const second = await serve(time, { storePath });
    expect((await second.call("GET", url("live", "true"))).body)
      .toMatchObject({ created_at: null, updated_at: null, expiresAt: 5_000 });
    expect(await second.put("live", 2)).toMatchObject({ created_at: null, updated_at: iso(2_000) });
    expect(await second.put("expired", 2)).toMatchObject({ created_at: iso(2_000), updated_at: iso(2_000) });
    time.now = 3_000;
    expect((await second.call("GET", url("live", "true"))).body)
      .toMatchObject({ created_at: null, updated_at: iso(2_000), expiresAt: 5_000 });
  });

  it("S3 persists original TTL and refreshes GET without changing timestamps", async () => {
    const time = { now: 1_000 };
    const first = await serve(time);
    await first.put("row", 2);
    await first.put("permanent");
    await first.close();
    time.now = 2_000;
    const second = await serve(time, { storePath: first.location });
    expect((await second.call("GET", url("row"))).body.expiresAt).toBe(3_000);
    expect((await second.call("GET", url("row", "false"))).body.expiresAt).toBe(3_000);
    expect((await second.call("GET", url("row", "true"))).body)
      .toMatchObject({ expiresAt: 4_000, created_at: iso(1_000), updated_at: iso(1_000) });
    expect((await second.call("GET", url("permanent", "true"))).body.expiresAt).toBeNull();
    time.now = 4_000;
    expect((await second.call("GET", url("row", "true"))).status).toBe(404);
  });

  it("S3 search null and false preserve default while true refreshes only the returned page", async () => {
    const time = { now: 1_000 };
    const served = await serve(time);
    for (const key of ["a", "b", "c"]) await served.put(key, 2);
    await served.put("filtered", 2, { text: "red" });
    time.now = 2_000;
    for (const refresh of [{}, { refresh_ttl: null }, { refresh_ttl: false }]) {
      const answer = await served.call("POST", SEARCH, { namespace: NS, ...refresh });
      expect(answer.status).toBe(200);
      expect(answer.body.items.every((item: any) => item.expiresAt === 3_000)).toBe(true);
    }
    expect((await served.call("POST", NAMESPACES, {})).status).toBe(200);
    const answer = await served.call("POST", SEARCH, { namespace: NS, query: "green", offset: 1, limit: 1, refresh_ttl: true });
    expect(answer.status).toBe(200);
    expect(answer.body.items).toMatchObject([{ key: "b", expiresAt: 4_000, created_at: iso(1_000), updated_at: iso(1_000) }]);
    expect(answer.body.items).toHaveLength(1);
    for (const key of ["a", "c", "filtered"]) expect((await served.call("GET", url(key))).body.expiresAt).toBe(3_000);
    time.now = 3_000;
    expect((await served.call("POST", SEARCH, { namespace: NS })).body.items.map((item: any) => item.key)).toEqual(["b"]);
  });

  it("S3 CONTROL rejects malformed and unsupported refresh inputs without side effects", async () => {
    const time = { now: 1_000 };
    const served = await serve(time);
    await served.put("row", 2);
    time.now = 2_000;
    for (const value of ["null", "TRUE", "1", "", "false&refresh_ttl=true"]) {
      const route = value.includes("&") ? `${url("row")}&refresh_ttl=${value}` : url("row", value);
      expect((await served.call("GET", route)).status).toBe(400);
    }
    for (const refresh_ttl of [0, 1, "true", {}, []]) {
      expect((await served.call("POST", SEARCH, { namespace: NS, refresh_ttl })).status).toBe(400);
    }
    expect((await served.call("DELETE", url("row", "false"))).status).toBe(400);
    expect((await served.call("PUT", ITEMS, { namespace: NS, key: "row", value: {}, refresh_ttl: true })).status).toBe(400);
    expect((await served.call("POST", NAMESPACES, { refresh_ttl: true })).status).toBe(400);
    expect((await served.call("GET", `${url("row")}&unknown=true`)).status).toBe(400);
    expect((await served.call("GET", url("row"))).body.expiresAt).toBe(3_000);
  });

  it("S3 denied and failed semantic reads never refresh TTL", async () => {
    const time = { now: 1_000 };
    let deny = false;
    let calls = 0;
    const embedder: MemoryEmbedder = { embed: () => { calls++; throw new Error("synthetic failure"); } };
    const served = await serve(time, { memoryStore: { embedder }, auth: { "*": () =>
      deny ? { allow: false, status: 403, reason: "denied" } : { allow: true } } });
    await served.put("row", 2);
    time.now = 2_000;
    expect((await served.call("GET", url("row", "true"), undefined, { authorization: "" })).status).toBe(401);
    deny = true;
    expect((await served.call("GET", url("row", "true"))).status).toBe(403);
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "q", refresh_ttl: true })).status).toBe(403);
    expect(calls).toBe(0);
    deny = false;
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "q", refresh_ttl: true })).status).toBe(503);
    expect(calls).toBeGreaterThan(0);
    expect((await served.call("GET", url("row"))).body.expiresAt).toBe(3_000);
  });

  it("S3 async search refreshes the returned page from completion time and excludes newly expired rows", async () => {
    const time = { now: 1_000 };
    const gate = barrier();
    const served = await serve(time, { memoryStore: { embedder: gate.embedder } });
    await served.put("a", 4);
    await served.put("b", 4);
    await served.put("expired", 1);
    const pending = served.call("POST", SEARCH, { namespace: NS, query: "q", offset: 1, limit: 1, refresh_ttl: true });
    try {
      expect(await Promise.race([gate.entered.then(() => true), pending.then(() => false)])).toBe(true);
      time.now = 2_000;
    } finally { gate.release(); }
    const answer = await pending;
    expect(answer.status).toBe(200);
    expect(answer.body.items).toMatchObject([{ key: "b", expiresAt: 6_000, created_at: iso(1_000), updated_at: iso(1_000) }]);
    expect(answer.body.items).toHaveLength(1);
    expect((await served.call("GET", url("a"))).body.expiresAt).toBe(5_000);
    expect((await served.call("GET", url("expired", "true"))).status).toBe(404);
  });

  it("S3 async refresh cannot mutate a same-clock replacement or resurrect a deletion", async () => {
    const time = { now: 1_000 };
    const gate = barrier();
    const served = await serve(time, { memoryStore: { embedder: gate.embedder } });
    for (const key of ["identical", "replaced", "deleted", "recreated"]) await served.put(key, 4);
    const pending = served.call("POST", SEARCH, { namespace: NS, query: "q", refresh_ttl: true });
    try {
      expect(await Promise.race([gate.entered.then(() => true), pending.then(() => false)])).toBe(true);
      await served.put("identical", 4);
      await served.put("replaced", 8, { text: "replacement" });
      expect((await served.call("DELETE", url("deleted"))).status).toBe(200);
      expect((await served.call("DELETE", url("recreated"))).status).toBe(200);
      await served.put("recreated", 4);
      time.now = 2_000;
    } finally { gate.release(); }
    expect((await pending).status).toBe(200);
    expect((await served.call("GET", url("identical"))).body.expiresAt).toBe(5_000);
    expect((await served.call("GET", url("recreated"))).body.expiresAt).toBe(5_000);
    expect((await served.call("GET", url("replaced"))).body)
      .toMatchObject({ value: { text: "replacement" }, expiresAt: 9_000, updated_at: iso(1_000) });
    expect((await served.call("GET", url("deleted"))).status).toBe(404);
  });
});
