// `GET /studio/v1/entries/{entryId}/subgraphs[/{namespace}]` in-process: the nested graphs of an entry with the
// schemas each declares, selection by namespace and `recurse`, the refusals, and the no-prototype-pollution rules.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient, withStudioToken, type StudioEntrySubgraphs } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioProject } from "../project/types.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const ROOT = mkdtempSync(path.join(tmpdir(), "studio-subgraphs-"));

const leaf: AgentWorkflow = {
  id: "leaf", name: "Leaf", entryNodeIds: ["start"], outputNodeId: "end",
  nodes: [{ id: "start", kind: "input" }, { id: "lookup", kind: "tool", config: { tool: "search" } }, { id: "end", kind: "output" }],
  edges: [{ id: "a", source: "start", target: "lookup" }, { id: "b", source: "lookup", target: "end" }]
};
const mapped: AgentWorkflow = {
  id: "mapped", name: "Mapped", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "inner", kind: "workflow", config: { workflow: leaf as never } }, { id: "out", kind: "output" }],
  edges: [{ id: "a", source: "in", target: "inner" }, { id: "b", source: "inner", target: "out" }]
};
const stateful: AgentWorkflow = {
  id: "stateful", name: "Stateful", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }], edges: [{ id: "a", source: "in", target: "out" }],
  state: { channels: {
    log: { reducer: "append", default: [] }, chat: { reducer: "messages" }, bag: { reducer: "merge", default: { a: 1 } },
    total: { reducer: "sum", default: 0 }, latest: { reducer: "last" }
  } }
};
const root: AgentWorkflow = {
  id: "root", name: "Root", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "plan", kind: "workflow", config: { workflow: stateful as never } },
    { id: "fan", kind: "map", config: { workflow: mapped as never } },
    { id: "out", kind: "output" }
  ],
  edges: [{ id: "a", source: "in", target: "plan" }, { id: "b", source: "plan", target: "fan" }, { id: "c", source: "fan", target: "out" }]
};
// A child node and a channel named __proto__ are data.
const hostile = JSON.parse(`{"id":"h","name":"H","entryNodeIds":["in"],"outputNodeId":"out","nodes":[{"id":"in","kind":"input"},
  {"id":"__proto__","kind":"workflow","config":{"workflow":{"id":"c","name":"C","nodes":[{"id":"x","kind":"input"}],"edges":[],
  "state":{"channels":{"__proto__":{"reducer":"append"},"constructor":{"reducer":"sum"}}}}}},{"id":"out","kind":"output"}],"edges":[]}`) as AgentWorkflow;
const flat: AgentWorkflow = {
  id: "flat", name: "Flat", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }], edges: [{ id: "a", source: "in", target: "out" }]
};
const tools = [{ name: "search", description: "Search.", inputSchema: { type: "object" }, execute: async () => ({}) }] as never;
const entry = (id: string, workflow: AgentWorkflow, carried: unknown = []) => ({
  id, kind: "workflow" as const, label: id, source: { module: `./${id}.ts`, export: "workflow" },
  body: { workflow, agents: [], tools: carried as never, fixture: { workflow } }
});
const project: StudioProject = {
  name: "subgraphs-test", root: ROOT, source: "manifest", secretValues: [],
  entries: [
    entry("root", root, tools), entry("flat", flat), entry("hostile", hostile),
    { id: "helper", kind: "agent", label: "Helper", source: { module: "./helper.ts", export: "helper" },
      body: { agent: { id: "helper", name: "Helper", model: "echo", instructions: "Help.", tools: [] }, agents: [], tools: [] } },
    { id: "broken", kind: "workflow", label: "broken", source: { module: "./broken.ts", export: "workflow" },
      loadError: { code: "module_failed", message: "Entry failed.", hint: null } }
  ]
};

const servers: StudioServerHandle[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  try { await Promise.all(servers.splice(0).map((server) => server.close())); } finally { for (const store of stores.splice(0)) store.close(); }
});
async function start(): Promise<{ url: string; client: StudioClient }> {
  const devStore = await StudioDevStore.open({ location: path.join(mkdtempSync(path.join(ROOT, "store-")), "runs.sqlite") });
  stores.push(devStore);
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  servers.push(server);
  return { url: server.url, client: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
}
const get = (url: string, suffix: string) => fetch(`${url}${suffix}`, withStudioToken(TOKEN));
const namespaces = (body: StudioEntrySubgraphs) => body.subgraphs.map((item) => item.namespace);

describe("Studio subgraphs route", () => {
  it("lists only the direct children without recurse, and every level with recurse=true", async () => {
    const { url } = await start();
    const shallow = await (await get(url, "/studio/v1/entries/root/subgraphs")).json() as StudioEntrySubgraphs;
    expect(shallow).toMatchObject({ protocol: "studio-subgraphs/1", entryId: "root" });
    expect(namespaces(shallow)).toEqual(["plan", "fan"]);
    const explicit = await (await get(url, "/studio/v1/entries/root/subgraphs?recurse=false")).json() as StudioEntrySubgraphs;
    expect(namespaces(explicit)).toEqual(["plan", "fan"]);
    const deep = await (await get(url, "/studio/v1/entries/root/subgraphs?recurse=true")).json() as StudioEntrySubgraphs;
    expect(namespaces(deep)).toEqual(["plan", "fan", "fan:inner"]);
    expect(deep.subgraphs.map((item) => [item.parentNamespace, item.mode, item.workflowId])).toEqual([
      [null, "workflow", "stateful"], [null, "map", "mapped"], ["fan", "workflow", "leaf"]
    ]);
    // Every namespace is a node id of the graph route at full xray.
    const graph = await (await get(url, "/studio/v1/entries/root/graph?xray=16")).json() as { nodes: { id: string; subgraph: unknown }[] };
    const ids = graph.nodes.filter((node) => node.subgraph !== null).map((node) => node.id).sort();
    expect(namespaces(deep).sort()).toEqual(ids);
  });

  it("selects one namespace, with its descendants only when recurse=true, and accepts an encoded nested namespace", async () => {
    const { url } = await start();
    const exact = await (await get(url, "/studio/v1/entries/root/subgraphs/fan")).json() as StudioEntrySubgraphs;
    expect(namespaces(exact)).toEqual(["fan"]);
    const withChildren = await (await get(url, "/studio/v1/entries/root/subgraphs/fan?recurse=true")).json() as StudioEntrySubgraphs;
    expect(namespaces(withChildren)).toEqual(["fan", "fan:inner"]);
    const nested = await get(url, `/studio/v1/entries/root/subgraphs/${encodeURIComponent("fan:inner")}`);
    expect(nested.status).toBe(200);
    expect(namespaces(await nested.json() as StudioEntrySubgraphs)).toEqual(["fan:inner"]);
    const sibling = await (await get(url, "/studio/v1/entries/root/subgraphs/plan?recurse=true")).json() as StudioEntrySubgraphs;
    expect(namespaces(sibling)).toEqual(["plan"]);
  });

  it("refuses an unknown namespace with 404, and a bad recurse, an extra key or bad encoding with 400", async () => {
    const { url } = await start();
    const unknown = await get(url, "/studio/v1/entries/root/subgraphs/nope");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: "subgraph_not_found", details: { entryId: "root", namespace: "nope" } } });
    // `inner` exists only as `fan:inner`: a local id is not a namespace.
    expect((await get(url, "/studio/v1/entries/root/subgraphs/inner")).status).toBe(404);
    for (const suffix of ["?recurse=yes", "?recurse=", "?recurse=true&recurse=false", "?xray=1", "?recurse=true&x=1"]) {
      const answer = await get(url, `/studio/v1/entries/root/subgraphs${suffix}`);
      expect(answer.status, suffix).toBe(400);
      expect(await answer.json()).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect((await get(url, "/studio/v1/entries/root/subgraphs/fan?recurse=1")).status).toBe(400);
    expect((await get(url, "/studio/v1/entries/root/subgraphs/%E0%A4%A")).status).toBe(400);
    expect((await get(url, "/studio/v1/entries/missing/subgraphs")).status).toBe(404);
    expect((await get(url, "/studio/v1/entries/broken/subgraphs")).status).toBe(409);
  });

  it("derives the state schema from the declared channels and leaves input, output, config and context null", async () => {
    const { url } = await start();
    const body = await (await get(url, "/studio/v1/entries/root/subgraphs?recurse=true")).json() as StudioEntrySubgraphs;
    const plan = body.subgraphs.find((item) => item.namespace === "plan")!;
    expect(plan.schemas).toEqual({
      input: null, output: null, config: null, context: null,
      state: { source: "workflow", schema: { type: "object", properties: {
        log: { type: "array", default: [] }, chat: { type: "array" }, bag: { type: "object", default: { a: 1 } },
        total: { type: "number", default: 0 }, latest: {}
      } } }
    });
    for (const item of body.subgraphs.filter((entry) => entry.namespace !== "plan")) {
      expect(item.schemas).toEqual({ input: null, output: null, state: null, config: null, context: null });
    }
    // The entry-level route is unchanged.
    expect(await (await get(url, "/studio/v1/entries/root/schemas")).json()).toMatchObject({ state: null });
  });

  it("scopes each carried tool to the subgraph whose tool nodes call it", async () => {
    const { url } = await start();
    const body = await (await get(url, "/studio/v1/entries/root/subgraphs?recurse=true")).json() as StudioEntrySubgraphs;
    const byNamespace = Object.fromEntries(body.subgraphs.map((item) => [item.namespace, item.tools]));
    expect(byNamespace["plan"]).toEqual([]);
    expect(byNamespace["fan"]).toEqual([]);
    expect(byNamespace["fan:inner"]).toEqual([{ name: "search", description: "Search.", input: { type: "object" }, nodeIds: ["fan:inner:lookup"] }]);
  });

  it("answers a node and a channel named __proto__ as data, without touching any prototype", async () => {
    const { url } = await start();
    const answer = await get(url, "/studio/v1/entries/hostile/subgraphs");
    expect(answer.status).toBe(200);
    const body = await answer.json() as StudioEntrySubgraphs;
    expect(namespaces(body)).toEqual(["__proto__"]);
    const properties = body.subgraphs[0]!.schemas.state!.schema["properties"] as object;
    expect(Object.keys(properties).sort()).toEqual(["__proto__", "constructor"]);
    expect(Object.hasOwn(properties, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>)["append"]).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect(Object.keys(Object.prototype)).toEqual([]);
  });

  it("answers 200 with an empty list for an agent entry and for a workflow with no nested graph", async () => {
    const { url, client } = await start();
    for (const id of ["helper", "flat"]) {
      expect(await (await get(url, `/studio/v1/entries/${id}/subgraphs?recurse=true`)).json())
        .toEqual({ protocol: "studio-subgraphs/1", entryId: id, subgraphs: [] });
    }
    expect((await get(url, "/studio/v1/entries/helper/subgraphs/anything")).status).toBe(404);
    expect(namespaces(await client.entrySubgraphs("root", { namespace: "fan:inner" }))).toEqual(["fan:inner"]);
    expect(namespaces(await client.entrySubgraphs("root", { recurse: true }))).toEqual(["plan", "fan", "fan:inner"]);
    expect(namespaces(await client.entrySubgraphs("root"))).toEqual(["plan", "fan"]);
  });

  it("requires the token", async () => {
    const { url } = await start();
    expect((await fetch(`${url}/studio/v1/entries/root/subgraphs`)).status).toBe(401);
  });
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
