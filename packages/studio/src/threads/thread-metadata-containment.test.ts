// listThreads and countThreads read the `metadata` filter as JSON containment, as LangGraph's thread search does
// (Postgres `metadata @> filter`): a nested filter matches a stored value that holds more, and an array filter matches
// when every filter element is contained by some stored element. The authorization scope stays an exact check on
// server-stamped keys. Real Studio HTTP routes over a SQLite dev store; no model call.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, studioAuthorization, type StudioThread } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { jsonContains } from "./thread-views.js";

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-thread-containment-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const entry = { id: "echo", kind: "workflow", label: "echo", source: { module: "./echo.ts", export: "workflow" },
    body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo, runnerOptions: {} } } };
  const project: StudioProject = { name: "thread-containment-test", root: dir, source: "manifest", secretValues: [], entries: [entry] };
  const server = await startStudioServer({ project, devStore, identity: { mode: "serve" } });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const scoped = (scope: Record<string, string>, pathAndQuery: string, init: RequestInit = {}) => fetch(`${server.url}${pathAndQuery}`, {
    ...init, headers: { authorization: studioAuthorization(server.token), "x-omega-thread-scope": JSON.stringify(scope),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }) }
  });
  return { client, devStore, scoped };
}

const names = (threads: readonly StudioThread[]) => threads.map((thread) => thread.name).sort();

describe("jsonContains", () => {
  it("lets a nested object filter match a stored object that holds more", () => {
    expect(jsonContains({ id: "x", name: "y" }, { id: "x" })).toBe(true);
    expect(jsonContains({ id: "x" }, { id: "x", role: "a" })).toBe(false);
    expect(jsonContains({ id: "x" }, { id: "z" })).toBe(false);
    expect(jsonContains({ a: { b: { c: 1, d: 2 } } }, { a: { b: { c: 1 } } })).toBe(true);
  });

  it("matches an array filter when every filter element is contained by some stored element, in any order", () => {
    expect(jsonContains(["b", "a"], ["a"])).toBe(true);
    expect(jsonContains(["b", "a"], ["a", "b", "a"])).toBe(true);
    expect(jsonContains(["b"], ["c"])).toBe(false);
    expect(jsonContains([{ id: 1, n: "x" }, { id: 2 }], [{ id: 1 }])).toBe(true);
    expect(jsonContains(["a"], [])).toBe(true);
  });

  it("does not match across kinds: a scalar is not an array of it, and an object is not an array", () => {
    expect(jsonContains(["a"], "a")).toBe(false);
    expect(jsonContains("a", ["a"])).toBe(false);
    expect(jsonContains({ a: 1 }, [{ a: 1 }])).toBe(false);
    expect(jsonContains([{ a: 1 }], { a: 1 })).toBe(false);
    expect(jsonContains(null, {})).toBe(false);
  });

  it("keeps scalar equality, with an empty object filter matching any object", () => {
    expect(jsonContains(1, 1)).toBe(true);
    expect(jsonContains(1, 2)).toBe(false);
    expect(jsonContains("1", 1)).toBe(false);
    expect(jsonContains(null, null)).toBe(true);
    expect(jsonContains({ a: 1 }, {})).toBe(true);
    expect(jsonContains([], {})).toBe(false);
  });

  it("reads own keys only", () => {
    const filter = JSON.parse('{"__proto__":{},"constructor":{}}') as unknown;
    expect(jsonContains({ a: 1 }, filter)).toBe(false);
    expect(jsonContains(JSON.parse('{"__proto__":{"x":1},"constructor":{}}'), filter)).toBe(true);
    expect(jsonContains({ a: 1 }, { toString: {} })).toBe(false);
  });
});

describe("thread search and count read metadata as containment", () => {
  async function seeded() {
    const world = await start();
    const { client } = world;
    await client.createThread({ entryId: "echo", name: "full", metadata: { user: { id: "x", name: "y" }, tags: ["b", "a"], n: 1, owner: "u1" } });
    await client.createThread({ entryId: "echo", name: "other", metadata: { user: { id: "z" }, tags: ["c"], n: 2, owner: "u2" } });
    await client.createThread({ entryId: "echo", name: "bare", metadata: { note: "none" } });
    return world;
  }
  const filter = (metadata: unknown) => ({ metadata: JSON.stringify(metadata) });

  it("a partial nested filter matches in search and count alike", async () => {
    const { client } = await seeded();
    const found = await client.listThreads(filter({ user: { id: "x" } }));
    expect(names(found.threads)).toEqual(["full"]);
    expect(found.total).toBe(1);
    expect(await client.countThreads({ metadata: { user: { id: "x" } } })).toEqual({ count: 1 });
  });

  it("a nested filter that differs or asks for more does not match", async () => {
    const { client } = await seeded();
    for (const metadata of [{ user: { id: "nobody" } }, { user: { id: "x", role: "a" } }]) {
      expect((await client.listThreads(filter(metadata))).total).toBe(0);
      expect(await client.countThreads({ metadata })).toEqual({ count: 0 });
    }
  });

  it("an array filter matches when every element is contained, and a scalar does not match an array", async () => {
    const { client } = await seeded();
    expect(names((await client.listThreads(filter({ tags: ["a"] }))).threads)).toEqual(["full"]);
    expect(await client.countThreads({ metadata: { tags: ["a"] } })).toEqual({ count: 1 });
    expect((await client.listThreads(filter({ tags: ["c", "a"] }))).total).toBe(0);
    expect((await client.listThreads(filter({ tags: ["d"] }))).total).toBe(0);
    expect((await client.listThreads(filter({ tags: "a" }))).total).toBe(0);
    expect(await client.countThreads({ metadata: { tags: "a" } })).toEqual({ count: 0 });
  });

  it("flat scalar filters and the empty object filter behave as before", async () => {
    const { client } = await seeded();
    expect(names((await client.listThreads(filter({ n: 1 }))).threads)).toEqual(["full"]);
    expect(names((await client.listThreads(filter({ user: {} }))).threads)).toEqual(["full", "other"]);
    expect((await client.listThreads(filter({ missing: {} }))).total).toBe(0);
    expect(await client.countThreads({ metadata: { n: 1 } })).toEqual({ count: 1 });
    expect(await client.countThreads({ metadata: { user: {} } })).toEqual({ count: 2 });
  });

  it("a __proto__ or constructor filter matches nothing that has no such own key", async () => {
    const { client } = await seeded();
    expect((await client.listThreads(filter(JSON.parse('{"__proto__":{}}')))).total).toBe(0);
    expect((await client.listThreads(filter(JSON.parse('{"constructor":{}}')))).total).toBe(0);
  });

  it("an authorization scope stays exact: a caller's filter only narrows the scoped set", async () => {
    const { client, devStore, scoped } = await seeded();
    const all = (await client.listThreads()).threads;
    const at = new Date().toISOString();
    for (const thread of all) {
      const owner = (thread.metadata as Record<string, unknown>).owner;
      if (typeof owner === "string") devStore.threads.update(thread.id, { metadata: { ...thread.metadata, "omega:stamped": ["owner"] }, }, at);
    }
    const list = async (scope: Record<string, string>, metadata?: unknown) => {
      const response = await scoped(scope, `/studio/v1/threads${metadata === undefined ? "" : `?metadata=${encodeURIComponent(JSON.stringify(metadata))}`}`);
      expect(response.status).toBe(200);
      return (await response.json()) as { threads: StudioThread[]; total: number };
    };
    const count = async (scope: Record<string, string>, metadata: unknown) => {
      const response = await scoped(scope, "/studio/v1/threads/count", { method: "POST", body: JSON.stringify({ metadata }) });
      return ((await response.json()) as { count: number }).count;
    };
    expect(names((await list({ owner: "u1" })).threads)).toEqual(["full"]);
    // A caller's own value for the scoped key cannot surface another owner's thread, nested or not.
    expect((await list({ owner: "u1" }, { owner: "u2" })).total).toBe(1);
    expect(names((await list({ owner: "u1" }, { owner: "u2" })).threads)).toEqual(["full"]);
    expect(names((await list({ owner: "u1" }, { user: { id: "z" } })).threads)).toEqual([]);
    expect(names((await list({ owner: "u1" }, { user: { id: "x" } })).threads)).toEqual(["full"]);
    // A scoped key stays an exact string match: an object or array in the caller's filter never reaches the stored string.
    for (const probe of [{ owner: { id: "u1" } }, { owner: ["u1"] }, { owner: [] }, { owner: {} }]) {
      expect(names((await list({ owner: "u1" }, probe)).threads)).toEqual(["full"]);
      expect(await count({ owner: "u1" }, probe)).toBe(1);
    }
    expect(await count({ owner: "u1" }, { user: { id: "z" } })).toBe(0);
    expect(await count({ owner: "u1" }, { user: { id: "x" } })).toBe(1);
  });
});

describe("T45B-VALUES-FILTER-DEDUPE", () => {
  it("a list filter's repeated primitives are matched once: a long run of repeats costs one scan", () => {
    const stored = Array.from({ length: 4000 }, (_, index) => index);
    const repeats = Array.from({ length: 4000 }, () => 3999);
    const started = performance.now();
    expect(jsonContains(stored, repeats)).toBe(true);
    expect(jsonContains(stored, [...repeats, 4000])).toBe(false);
    expect(jsonContains(stored, [1, "1", true, null, 1, "1", true, null])).toBe(false);
    expect(jsonContains([1, "1", true, null], [1, "1", true, null, 1, "1", true, null])).toBe(true);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
