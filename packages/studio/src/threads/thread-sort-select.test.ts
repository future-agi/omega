// listThreads sort=id|status and select=values|interrupts over the real HTTP routes. Workflows without agents run with no model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, withStudioToken } from "@omega/studio-protocol";
import { listInterrupts } from "@omega/studio-protocol/client";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const parking: AgentWorkflow = {
  id: "parking", name: "Parking", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "reply", kind: "wait", config: { resumeKey: "answer" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(serve = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-thread-sort-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const entry = (id: string, workflow: AgentWorkflow) => ({
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: {} } }
  });
  const project: StudioProject = { name: "thread-sort-test", root: dir, source: "manifest", secretValues: [], entries: [entry("echo", echo), entry("parking", parking)] };
  const server = await startStudioServer({ project, devStore, ...(serve ? { identity: { mode: "serve" as const } } : {}) });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  return Object.assign(new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch }), { devStore, url: server.url, token: server.token });
}

type Listed = { threads: Array<{ id: string; interrupts?: Array<{ id: string; runId: string; threadId: string | null; status: string }> }> };

it("sorts by id ascending and descending", async () => {
  const client = await start();
  for (const id of ["tb", "ta", "tc"]) await client.createThread({ threadId: id, entryId: "echo" });
  expect((await client.listThreads({ sort: "id" })).threads.map((t) => t.id)).toEqual(["ta", "tb", "tc"]);
  expect((await client.listThreads({ sort: "id", order: "desc" })).threads.map((t) => t.id)).toEqual(["tc", "tb", "ta"]);
});

it("sorts by status with ties broken by id, and pages stably", async () => {
  const client = await start();
  await client.createThread({ threadId: "i2", entryId: "echo" });
  await client.createThread({ threadId: "i1", entryId: "echo" });
  await client.createThread({ threadId: "w1", entryId: "parking" });
  await client.runOnThread("w1", { input: "wait" });
  const all = (await client.listThreads({ sort: "status" })).threads.map((t) => [t.status, t.id]);
  expect(all).toEqual([["idle", "i1"], ["idle", "i2"], ["waiting", "w1"]]);
  const first = await client.listThreads({ sort: "status", limit: "2" }), second = await client.listThreads({ sort: "status", limit: "2", offset: "2" });
  expect([...first.threads, ...second.threads].map((t) => t.id)).toEqual(["i1", "i2", "w1"]);
  expect((await client.listThreads({ sort: "status", order: "desc" })).threads.map((t) => t.id)).toEqual(["w1", "i2", "i1"]); // the id tie-break flips with the order, as it does for every sort
});

it("select=updatedAt,lastRunId gives the time and the last run of each thread, oldest first, and null before any run", async () => {
  const client = await start();
  for (const id of ["r1", "n1"]) await client.createThread({ threadId: id, entryId: "echo" });
  await client.runOnThread("r1", { input: "first" });
  const last = await client.runOnThread("r1", { input: "second" });
  const { threads } = await client.listThreads({ entry: "echo", select: "updatedAt,lastRunId", sort: "updatedAt", order: "asc", limit: "100", offset: "0" });
  const time = expect.any(String) as unknown as string;
  expect(threads).toEqual([{ id: "n1", updatedAt: time, lastRunId: null }, { id: "r1", updatedAt: time, lastRunId: last.id }]);
});

it("select=values equals the thread state values, and is null before any run", async () => {
  const client = await start();
  await client.createThread({ threadId: "r1", entryId: "echo" });
  await client.createThread({ threadId: "n1", entryId: "echo" });
  await client.runOnThread("r1", { input: "hello" });
  const list = (await client.listThreads({ select: "values", sort: "id" })).threads as unknown as Array<{ id: string; values: unknown }>;
  const state = await client.threadState("r1");
  expect(list.map((t) => t.id)).toEqual(["n1", "r1"]);
  expect(list[0]!.values).toBeNull();
  expect(list[1]!.values).toEqual(state.state?.values);
  expect(list[1]!.values).not.toBeNull();
});

it("select=interrupts lists a pending interrupt on a waiting thread and [] on an idle one", async () => {
  const client = await start();
  await client.createThread({ threadId: "idle1", entryId: "echo" });
  await client.createThread({ threadId: "wait1", entryId: "parking" });
  await client.runOnThread("wait1", { input: "wait" });
  const list = (await client.listThreads({ select: "interrupts", sort: "id" })).threads as unknown as Array<{ id: string; interrupts: Array<{ threadId: string | null; status: string }> }>;
  expect(list.map((t) => t.id)).toEqual(["idle1", "wait1"]);
  expect(list[0]!.interrupts).toEqual([]);
  expect(list[1]!.interrupts.length).toBeGreaterThan(0);
  expect(list[1]!.interrupts.every((i) => i.threadId === "wait1" && i.status === "pending")).toBe(true);
  // The contents are the interrupt list's own rows for that thread, not only their count.
  const expected = (await listInterrupts(client, { threadId: "wait1" })).interrupts;
  expect(expected.length).toBe(1);
  expect(list[1]!.interrupts).toEqual(expected);
  expect(list[1]!.interrupts[0]).toMatchObject({ id: expected[0]!.id, runId: expected[0]!.runId, threadId: "wait1", status: "pending", kind: "wait" });
});

// This pins the list route's scope filter: the page is already scoped before interrupts are attached, so the guards in
// thread-select-state.ts are defence in depth that no deterministic test can tell apart from the route filter.
it("select=interrupts never carries a pending interrupt of a thread outside the caller's scope (the route scope filter)", async () => {
  const client = await start(true);
  await client.createThread({ threadId: "mine", entryId: "parking" });
  await client.createThread({ threadId: "theirs", entryId: "parking" });
  const mineRun = await client.runOnThread("mine", { input: "wait" });
  const theirsRun = await client.runOnThread("theirs", { input: "wait" });
  for (const [id, tenant] of [["mine", "a"], ["theirs", "b"]] as const) {
    client.devStore.threads.update(id, { metadata: { tenant, "omega:stamped": ["tenant"] } }, new Date().toISOString());
  }
  const theirsInterrupts = (await listInterrupts(client, { threadId: "theirs" })).interrupts;
  expect(theirsInterrupts.map((i) => i.status)).toEqual(["pending"]); // The out-of-scope pause exists while the scoped caller lists.
  const response = await decidedFetch(`${client.url}/studio/v1/threads?select=id,interrupts&sort=id`, withStudioToken(client.token, {
    headers: { "x-omega-thread-scope": JSON.stringify({ tenant: "a" }) }
  }));
  expect(response.status).toBe(200);
  const text = await response.text(), body = JSON.parse(text) as Listed;
  expect(body.threads.map((t) => t.id)).toEqual(["mine"]);
  expect(body.threads[0]!.interrupts!.map((i) => [i.threadId, i.runId, i.status])).toEqual([["mine", mineRun.id, "pending"]]);
  expect(text).not.toContain("theirs");
  expect(text).not.toContain(theirsRun.id);
  expect(text).not.toContain(theirsInterrupts[0]!.id);
});

// Pins the page shape (which threads are on the page); the interrupts follow the page.
it("select=interrupts with limit=1 carries only the interrupts of the threads on that page (the page shape)", async () => {
  const client = await start();
  await client.createThread({ threadId: "p1", entryId: "parking" });
  await client.createThread({ threadId: "p2", entryId: "parking" });
  const firstRun = await client.runOnThread("p1", { input: "wait" });
  const secondRun = await client.runOnThread("p2", { input: "wait" });
  const second = (await listInterrupts(client, { threadId: "p2" })).interrupts;
  expect(second.length).toBe(1);
  const response = await decidedFetch(`${client.url}/studio/v1/threads?select=id,interrupts&sort=id&limit=1`, withStudioToken(client.token));
  expect(response.status).toBe(200);
  const text = await response.text(), page1 = JSON.parse(text) as Listed;
  expect(page1.threads.map((t) => t.id)).toEqual(["p1"]);
  expect(page1.threads[0]!.interrupts!.map((i) => [i.threadId, i.runId])).toEqual([["p1", firstRun.id]]);
  expect(text).not.toContain(secondRun.id);
  expect(text).not.toContain(second[0]!.id);
  const page2 = (await client.listThreads({ select: "id,interrupts", sort: "id", limit: "1", offset: "1" })).threads as unknown as Listed["threads"];
  expect(page2.map((t) => t.id)).toEqual(["p2"]);
  expect(page2[0]!.interrupts!.map((i) => i.id)).toEqual([second[0]!.id]);
});

it("a list that does not select values or interrupts carries neither", async () => {
  const client = await start();
  await client.createThread({ threadId: "p1", entryId: "echo" });
  await client.runOnThread("p1", { input: "x" });
  const plain = (await client.listThreads()).threads[0]!;
  expect(Object.keys(plain)).not.toContain("values");
  expect(Object.keys(plain)).not.toContain("interrupts");
  expect(Object.keys((await client.listThreads({ select: "name" })).threads[0]!).sort()).toEqual(["id", "name"]);
});

it("select=name or no select reads no thread state; select=values adds one head read per page thread", async () => {
  const client = await start();
  for (const id of ["s1", "s2"]) { await client.createThread({ threadId: id, entryId: "echo" }); await client.runOnThread(id, { input: "x" }); }
  const runsOf = vi.spyOn(client.devStore.threads, "runsOf");
  const reads = async (query?: Record<string, string>) => { runsOf.mockClear(); await client.listThreads(query); return runsOf.mock.calls.map(([id]) => id).sort(); };
  const plain = await reads(), named = await reads({ select: "name" }), valued = await reads({ select: "values" });
  expect(named).toEqual(plain);
  // The values select reads each page thread's runs once more for its state head, and nothing else.
  expect(valued).toEqual([...plain, "s1", "s2"].sort());
});

it("count still refuses sort and select", async () => {
  const client = await start();
  await expect(client.countThreads({ sort: "id" } as never)).rejects.toThrow();
  await expect(client.countThreads({ select: ["values"] } as never)).rejects.toThrow();
});
