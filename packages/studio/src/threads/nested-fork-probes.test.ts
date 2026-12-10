// Probes of a write at a grandchild and below: a changed graph, the names a deep edit composes, and parallel nested runs on
// one store file. Deterministic native workflows over real HTTP routes and SQLite; no model, no provider, no external service.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import { STUDIO_COMPONENT_SCHEMAS, StudioClient, validateStudioJsonSchema } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../../../.omega/nested-fork-probes/", import.meta.url));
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

async function fixture(options: { readonly dir?: string; readonly workflows?: AgentWorkflow[] } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = options.dir ?? await mkdtemp(path.join(SCRATCH, "nested-fork-probes-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "nested-fork-probes-test", root: dir, source: "manifest", secretValues: [],
    entries: (options.workflows ?? [nested]).map((workflow) => ({
      id: workflow.id, kind: "workflow", label: workflow.name, source: { module: `./${workflow.id}.ts`, export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } }
    }))
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); if (options.dir === undefined) await rm(dir, { recursive: true, force: true }); });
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
  const closeServer = async () => { await server.close(); devStore.close(); };
  const state = (threadId: string, query = "") => call("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/state${query}`);
  const history = (threadId: string, query = "") => call("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/history${query}`);
  const write = (threadId: string, body: unknown) => call("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, body);
  return { client, state, history, write, del, post, devStore, dir, closeServer };
}



const afterStep = (items: Array<Record<string, any>>, node: string) =>
  items.find((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.completedNodeIds.includes(node));
/** The node that finishes first at each level: the innermost workflow is `asking`, the others are `around`. */
const firstNode = (namespace: string) => namespace === "mid:mid:mid" ? "in" : "input";
const at = (namespace: string) => `?checkpointNs=${encodeURIComponent(namespace)}&limit=200`;

// The same entry id with another graph: the thread's runs were made on the first.
const changedAbove: AgentWorkflow = { ...nested, nodes: [...nested.nodes, { id: "extra", kind: "decision" }] };
const innerChanged = around("nested", around("inner", around("innermost", { ...asking, nodes: [...asking.nodes, { id: "extra", kind: "decision" }] })));

describe.each([["mid", "the child"], ["mid:mid", "the grandchild"], ["mid:mid:mid", "the great-grandchild"]] as const)("a write at %s", (namespace, who) => {
  it(`is refused when the top graph changed since the run, as for one level (${who})`, async () => {
    const first = await fixture();
    const thread = await first.client.createThread({ entryId: "nested" });
    await first.client.runOnThread(thread.id, { input: { topic: "go" } });
    const found = afterStep((await first.history(thread.id, at(namespace))).body.items, firstNode(namespace))!;
    await first.closeServer();
    const second = await fixture({ dir: first.dir, workflows: [changedAbove] });
    const written = await second.write(thread.id, { values: { note: "edited" }, checkpointId: found.checkpoint.id, checkpointNs: namespace });
    expect([409, 422], JSON.stringify(written.body)).toContain(written.status);
    expect(written.body.error.code).toMatch(/drift|changed|workflow/);
  });

  it(`is refused when the child workflow of its level changed since the run (${who})`, async () => {
    const first = await fixture();
    const thread = await first.client.createThread({ entryId: "nested" });
    await first.client.runOnThread(thread.id, { input: { topic: "go" } });
    const found = afterStep((await first.history(thread.id, at(namespace))).body.items, firstNode(namespace))!;
    await first.closeServer();
    const second = await fixture({ dir: first.dir, workflows: [innerChanged] });
    const written = await second.write(thread.id, { values: { note: "edited" }, checkpointId: found.checkpoint.id, checkpointNs: namespace });
    expect([409, 422], JSON.stringify(written.body)).toContain(written.status);
  });

  it(`names the edited node by the whole path of scopes, and the new run's history keeps the namespace (${who})`, async () => {
    const f = await fixture();
    const thread = await f.client.createThread({ entryId: "nested" });
    await f.client.runOnThread(thread.id, { input: { topic: "go" } });
    const found = afterStep((await f.history(thread.id, at(namespace))).body.items, firstNode(namespace))!;
    const written = await f.write(thread.id, { values: { note: "edited" }, checkpointId: found.checkpoint.id, checkpointNs: namespace });
    expect(written.status).toBe(201);
    expect(written.body.plan.editedNodeIds).toEqual([`${namespace.split(":").join("/")}/${firstNode(namespace)}`]);
    const after = (await f.history(thread.id, at(namespace))).body.items as Array<Record<string, any>>;
    for (const item of after) expect(item.checkpointNs).toBe(namespace);
  });
});

// What the child store holds for a fork must survive its original: the guards for the history kept by the links a run holds.
describe("the history a fork inherited", () => {
  it("is unchanged at every depth after its original run is deleted", async () => {
    const f = await fixture();
    const thread = await f.client.createThread({ entryId: "nested" });
    const original = await f.client.runOnThread(thread.id, { input: { topic: "go" } });
    const found = afterStep((await f.history(thread.id, at("mid:mid:mid"))).body.items, "in")!;
    const written = await f.write(thread.id, { values: { note: "edited" }, checkpointId: found.checkpoint.id, checkpointNs: "mid:mid:mid" });
    expect(written.status).toBe(201);
    const fork = written.body.run.id as string;
    const links = () => f.devStore.sqlite.prepare("SELECT parent_run_id, child_run_id FROM omega_child_checkpoint_links").all() as Array<{ parent_run_id: string; child_run_id: string }>;
    const reach = async () => {
      const seen = new Map<string, number>();
      const queue = [fork];
      while (queue.length > 0) {
        const parent = queue.shift()!;
        for (const link of links().filter((item) => item.parent_run_id === parent)) {
          if (seen.has(link.child_run_id)) continue;
          seen.set(link.child_run_id, (await f.devStore.childCheckpoints.childCheckpoints(link.child_run_id)).length);
          queue.push(link.child_run_id);
        }
      }
      return [...seen.entries()].sort();
    };
    const before = await reach();
    expect(before.length).toBeGreaterThanOrEqual(3);
    expect((await f.post(`/studio/v1/runs/${encodeURIComponent(original.id)}/cancel`, {})).status).toBe(200);
    expect((await f.del(`/studio/v1/runs/${encodeURIComponent(original.id)}`)).status).toBe(200);
    expect(await reach()).toEqual(before);
  });

  it("is recorded as the run goes: a nested run's child entries exist before the run ends", async () => {
    const f = await fixture();
    const thread = await f.client.createThread({ entryId: "nested" });
    const run = await f.client.runOnThread(thread.id, { input: { topic: "go" } });
    expect(run.status).toBe("waiting");
    const parents = (f.devStore.sqlite.prepare("SELECT DISTINCT parent_run_id FROM omega_child_checkpoint_runs WHERE parent_run_id = ?").all(run.id) as unknown[]).length;
    expect(parents).toBe(1);
  });
});

describe("parallel nested runs", () => {
  it("lose no child entries and show no busy error to a client", async () => {
    const f = await fixture();
    const threads = await Promise.all([1, 2, 3, 4].map(() => f.client.createThread({ entryId: "nested" })));
    const runs = await Promise.all(threads.map((thread, index) => f.client.runOnThread(thread.id, { input: { topic: `go-${index}` } })));
    for (const run of runs) expect(run.status).toBe("waiting");
    // Each run holds three child runs (the child, the grandchild and the great-grandchild).
    expect(await f.devStore.childCheckpoints.size()).toBe(12);
    for (const thread of threads) {
      for (const namespace of ["mid", "mid:mid", "mid:mid:mid"]) {
        const page = await f.history(thread.id, at(namespace));
        expect(page.status).toBe(200);
        expect((page.body.items as unknown[]).length, `${thread.id} at ${namespace}`).toBeGreaterThan(1);
      }
    }
  });
});
