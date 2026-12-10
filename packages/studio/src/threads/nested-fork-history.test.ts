// A fork owns the descendant history it inherits: deleting the run it came from, while the fork is paused or after it
// continued, leaves the history at every depth unchanged. Deterministic native workflows over real HTTP routes and SQLite;
// no model, no provider, no external service.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import { STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../../../.omega/nested-fork-history/", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });


const asking: AgentWorkflow = {
  id: "asking", name: "Asking child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "ask", kind: "wait", config: { resumeKey: "answer" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "ask" }, { id: "b", source: "ask", target: "out" }]
};
// Two nodes finish in the same step, so a write at that step cannot default `asNode`.
const fanned: AgentWorkflow = {
  id: "fanned", name: "Fanned child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "left", kind: "decision", config: { input: { side: "left" } } }, { id: "right", kind: "decision", config: { input: { side: "right" } } },
    { id: "ask", kind: "wait", config: { resumeKey: "answer" } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "left" }, { id: "b", source: "in", target: "right" }, { id: "c", source: "left", target: "ask" }, { id: "d", source: "right", target: "ask" }, { id: "e", source: "ask", target: "out" }]
};
const around = (id: string, child: AgentWorkflow): AgentWorkflow => ({
  id, name: id, entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "workflow", config: { workflow: child as unknown as JsonObject } }, { id: "final", kind: "output" }],
  edges: [{ id: "i-m", source: "input", target: "mid" }, { id: "m-f", source: "mid", target: "final" }]
});
const nested = around("nested", around("inner", around("innermost", asking)));
const schemas = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const expectSchema = (name: string, body: unknown) =>
  expect(validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, body, schemas)).toEqual([]);

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "nested-fork-history-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "nested-fork-history-test", root: dir, source: "manifest", secretValues: [],
    entries: [nested].map((workflow) => ({
      id: workflow.id, kind: "workflow", label: workflow.name, source: { module: `./${workflow.id}.ts`, export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } }
    }))
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${server.url}${route}`, {
      method, headers: { authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: JSON.parse(await response.text()) as Record<string, any> };
  };
  const del = (route: string) => call("DELETE", route);
  const post = (route: string, body?: unknown) => call("POST", route, body);
  const state = (threadId: string, query = "") => call("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/state${query}`);
  const history = (threadId: string, query = "") => call("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/history${query}`);
  const write = (threadId: string, body: unknown) => call("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, body);
  return { client, state, history, write, del, post, devStore };
}


const NAMESPACES = ["mid", "mid:mid", "mid:mid:mid"];

/** The checkpoint ids of every child run a run reaches through its links, level by level, as the store holds them now. */
async function inherited(devStore: StudioDevStore, runId: string): Promise<Record<string, string[]>> {
  const links = devStore.sqlite.prepare("SELECT parent_run_id, child_run_id FROM omega_child_checkpoint_links").all() as Array<{ parent_run_id: string; child_run_id: string }>;
  const found: Record<string, string[]> = {};
  const queue = [runId];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const link of links.filter((item) => item.parent_run_id === parent)) {
      if (link.child_run_id in found) continue;
      found[link.child_run_id] = (await devStore.childCheckpoints.childCheckpoints(link.child_run_id)).map((item) => item.id);
      queue.push(link.child_run_id);
    }
  }
  return found;
}

async function startWithFork(kind: "paused" | "continued") {
  const f = await fixture();
  const thread = await f.client.createThread({ entryId: "nested" });
  const original = await f.client.runOnThread(thread.id, { input: { topic: "go" } });
  const items = (await f.history(thread.id, "?checkpointNs=mid%3Amid%3Amid&limit=200")).body.items as Array<Record<string, any>>;
  const at = items.find((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.completedNodeIds.includes("in"))!;
  const written = await f.write(thread.id, { values: { note: "edited" }, checkpointId: at.checkpoint.id, checkpointNs: "mid:mid:mid" });
  expect(written.status).toBe(201);
  expect(written.body.run.status).toBe("paused");
  const forks = [written.body.run.id as string];
  if (kind === "continued") {
    const done = await f.post(`/studio/v1/runs/${encodeURIComponent(forks[0]!)}/continue`, {});
    expect(done.status).toBe(200);
    forks.push((done.body.run?.id ?? done.body.id) as string);
    expect(forks.at(-1), JSON.stringify(Object.keys(done.body))).toBeTypeOf("string");
  }
  // The run that holds the fork's history now: the paused fork itself, or the run that continued it.
  return { ...f, thread, original: original.id, forks, holder: forks.at(-1)! };
}

const remove = async (f: { post: (route: string, body?: unknown) => Promise<{ status: number }>; del: (route: string) => Promise<{ status: number }> }, runId: string) => {
  expect((await f.post(`/studio/v1/runs/${encodeURIComponent(runId)}/cancel`, {})).status).toBe(200);
  expect((await f.del(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status).toBe(200);
};

describe.each(["paused", "continued"] as const)("deleting the original run of a %s fork", (kind) => {
  it("leaves the child history the fork inherited unchanged at every depth", async () => {
    const f = await startWithFork(kind);
    const before = await inherited(f.devStore, f.holder);
    // The child, the grandchild and the great-grandchild: three levels of entries, each with checkpoints.
    expect(Object.keys(before).length).toBeGreaterThanOrEqual(3);
    for (const [child, ids] of Object.entries(before)) expect(ids.length, `the history of ${child}`).toBeGreaterThan(0);
    await remove(f, f.original);
    expect(await inherited(f.devStore, f.holder)).toEqual(before);
    for (const namespace of NAMESPACES) {
      const page = await f.history(f.thread.id, `?checkpointNs=${encodeURIComponent(namespace)}&limit=200`);
      expect(page.status).toBe(200);
      expect((page.body.items as unknown[]).length, `the history at ${namespace}`).toBeGreaterThan(0);
    }
  });

  it("removes the history once the last run that holds it is deleted", async () => {
    const f = await startWithFork(kind);
    await remove(f, f.original);
    // Continuing a paused fork may replace it with the run that continued it: remove whichever of them is still there.
    for (const fork of f.forks) {
      if ((await f.post(`/studio/v1/runs/${encodeURIComponent(fork)}/cancel`, {})).status === 404) continue;
      expect((await f.del(`/studio/v1/runs/${encodeURIComponent(fork)}`)).status).toBe(200);
    }
    expect(await f.devStore.childCheckpoints.size()).toBe(0);
  });
});

describe("a continued run", () => {
  it("keeps one copy of each checkpoint when its history is read after the continue", async () => {
    const f = await startWithFork("continued");
    for (const namespace of NAMESPACES) {
      const page = await f.history(f.thread.id, `?checkpointNs=${encodeURIComponent(namespace)}&limit=200`);
      expect(page.status).toBe(200);
      const ids = (page.body.items as Array<Record<string, any>>).map((item) => item.checkpoint.id as string);
      expect(new Set(ids).size, `the checkpoints at ${namespace}`).toBe(ids.length);
    }
  });

  it("records its descendants under its own id, not under the id of the attempt that continued it", async () => {
    const f = await startWithFork("continued");
    const known = new Set([f.original, ...f.forks]);
    const children = new Set((f.devStore.sqlite.prepare("SELECT child_run_id FROM omega_child_checkpoint_runs").all() as Array<{ child_run_id: string }>).map((row) => row.child_run_id));
    const parents = [
      ...(f.devStore.sqlite.prepare("SELECT parent_run_id FROM omega_child_checkpoint_runs").all() as Array<{ parent_run_id: string }>),
      ...(f.devStore.sqlite.prepare("SELECT parent_run_id FROM omega_child_checkpoint_links").all() as Array<{ parent_run_id: string }>)
    ].map((row) => row.parent_run_id).filter((id) => !children.has(id));
    expect(parents.length).toBeGreaterThan(0);
    for (const parent of parents) expect(known.has(parent), `${parent} is the id of a run`).toBe(true);
  });

  it("is deleted with the descendant rows an older store keyed by the continuing attempt's id", async () => {
    const f = await fixture();
    const thread = await f.client.createThread({ entryId: "nested" });
    const run = await f.client.runOnThread(thread.id, { input: { topic: "go" } });
    // An older store recorded the rows of a continued run under the attempt's id, which no run is named by.
    const attempt = "workflow_run_attempt-that-continued";
    f.devStore.sqlite.prepare("UPDATE omega_child_checkpoint_runs SET parent_run_id = ? WHERE parent_run_id = ?").run(attempt, run.id);
    f.devStore.sqlite.prepare("UPDATE omega_child_checkpoint_links SET parent_run_id = ? WHERE parent_run_id = ?").run(attempt, run.id);
    expect(await f.devStore.childCheckpoints.size()).toBe(3);
    expect((await f.post(`/studio/v1/runs/${encodeURIComponent(run.id)}/cancel`, {})).status).toBe(200);
    expect((await f.del(`/studio/v1/runs/${encodeURIComponent(run.id)}`)).status).toBe(200);
    expect(await f.devStore.childCheckpoints.size()).toBe(0);
  });
});
