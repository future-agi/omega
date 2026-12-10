// POST /studio/v1/threads/count over the real HTTP routes: the count equals listThreads' total for the same filters.
// Workflows without agents run with no model; nothing reaches a provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, studioAuthorization } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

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

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-count-threads-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const entry = (id: string, workflow: AgentWorkflow) => ({
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: {} } }
  });
  const project: StudioProject = { name: "count-threads-test", root: dir, source: "manifest", secretValues: [], entries: [entry("echo", echo), entry("parking", parking)] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const count = (body: unknown, key?: string) => fetch(`${server.url}/studio/v1/threads/count`, {
    method: "POST", headers: { authorization: studioAuthorization(server.token), "content-type": "application/json", ...(key === undefined ? {} : { "idempotency-key": key }) },
    body: JSON.stringify(body)
  });
  const receipts = async () => (await (await fetch(`${server.url}/studio/v1/receipts`, { headers: { authorization: studioAuthorization(server.token) } })).json()).total as number;
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), count, receipts };
}

it("counts exactly the threads listThreads returns across all pages for the same filters", async () => {
  const { client, count } = await start();
  for (let index = 0; index < 3; index++) await client.createThread({ entryId: "echo", name: `a${index}`, metadata: { team: "a" } });
  const parked = await client.createThread({ entryId: "parking", name: "b0", metadata: { team: "b" } });
  await client.createThread({ entryId: "echo", name: "bz1", metadata: { team: "b" } });
  await client.runOnThread(parked.id, { input: "wait" });
  const cases: Array<[Record<string, unknown>, Record<string, string>, number]> = [
    [{}, {}, 5],
    [{ metadata: { team: "a" } }, { metadata: JSON.stringify({ team: "a" }) }, 3],
    [{ status: "waiting" }, { status: "waiting" }, 1],
    [{ status: "idle", metadata: { team: "b" } }, { status: "idle", metadata: JSON.stringify({ team: "b" }) }, 1],
    [{ entry: "parking", search: "b" }, { entry: "parking", search: "b" }, 1],
    // "z" is not a hex digit, so no generated thread id can match this search.
    [{ search: "bz" }, { search: "bz" }, 1],
    [{ metadata: { team: "nobody" } }, { metadata: JSON.stringify({ team: "nobody" }) }, 0]
  ];
  for (const [body, query, expected] of cases) {
    const response = await count(body);
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(await response.json()).toEqual({ count: expected });
    // The list's own total, paged one at a time so the count spans every page.
    expect((await client.listThreads({ ...query, limit: "1" })).total).toBe(expected);
  }
}, 30_000);

it("is a read: it writes no receipt and an Idempotency-Key never replays a stale count", async () => {
  const { client, count, receipts } = await start();
  for (let index = 0; index < 3; index++) await client.createThread({ entryId: "echo", name: `t${index}` });
  const before = await receipts();
  const first = await count({}, "k1");
  expect(first.headers.get("studio-receipt-id")).toBeNull();
  expect(await first.json()).toEqual({ count: 3 });
  expect(await receipts()).toBe(before);
  await client.createThread({ entryId: "echo", name: "t3" });
  const again = await count({}, "k1");
  expect(again.headers.get("idempotent-replayed")).toBeNull();
  expect(await again.json()).toEqual({ count: 4 });
}, 30_000);

it("refuses list-only and unknown fields and malformed filters with invalid_request naming the field", async () => {
  const { count } = await start();
  for (const field of ["sort", "order", "limit", "offset", "cursor", "nope"]) {
    const response = await count({ [field]: field === "limit" || field === "offset" ? 1 : "name" });
    expect(response.status, field).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field } } });
  }
  for (const [body, field] of [[{ status: "bogus" }, "status"], [{ metadata: "{}" }, "metadata"], [{ search: 1 }, "search"]] as const) {
    const response = await count(body);
    expect(response.status, field).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field } } });
  }
  expect((await count([])).status).toBe(400);
}, 30_000);
