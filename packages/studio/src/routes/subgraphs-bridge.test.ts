// `GET /studio/v1/entries/{entryId}/subgraphs[/{namespace}]` for a bridged Python LangGraph entry: the compiled subgraphs its
// description drew, by qualified id, each with the schemas the entry described for it and null for any it did not.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeTopology, bridgeWorkflow, parseDescription } from "@omega/studio-adapter-bridge";
import { StudioClient, checkResponse, studioOpenApiDocument, withStudioToken, type StudioEntrySubgraphs } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioProject } from "../project/types.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const ROOT = mkdtempSync(path.join(tmpdir(), "studio-subgraphs-bridge-"));

const nodes = (prefix: string, ids: string[]) => ids.map(id => ({ id: prefix + id, label: id }));
const edge = (source: string, target: string) => ({ source, target, conditional: false, label: null });
const stateSchema = { title: "State", type: "object", properties: { total: { type: "integer", default: null } } };
const nested = {
  schema: "langgraph-root/1",
  nodes: nodes("", ["__start__", "first", "last", "side", "__end__"]),
  edges: [edge("__start__", "first"), edge("first", "last"), edge("last", "side"), edge("side", "__end__")],
  groups: [{
    id: "last",
    nodes: nodes("last:", ["__start__", "inner", "__end__"]),
    edges: [edge("last:__start__", "last:inner"), edge("last:inner", "last:__end__")],
    schemas: { input: { title: "LastInput" }, output: { title: "LastOutput" }, state: stateSchema, config: {}, context: { title: "Ctx", type: "object" } },
    groups: [{
      id: "last:inner",
      nodes: nodes("last:inner:", ["__start__", "leaf", "__end__"]),
      edges: [edge("last:inner:__start__", "last:inner:leaf"), edge("last:inner:leaf", "last:inner:__end__")],
      schemas: { state: stateSchema, input: "not an object", unknown: { title: "dropped" } }
    }]
  }, {
    id: "side",
    nodes: nodes("side:", ["__start__", "work", "__end__"]),
    edges: [edge("side:__start__", "side:work"), edge("side:work", "side:__end__")]
  }]
};
const describeEntry = (graph: unknown, id = "chosen") => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [{
  id, label: "LangGraph", framework: "langgraph", state: "native", streams: ["message", "update", "custom"], interrupts: true, requiredEnv: [], graph
}] }).entries[0]!;
const bridgeEntry = (id: string, graph: unknown) => ({
  id, kind: "bridge" as const, label: id, source: { module: "langgraph.json", export: id },
  body: { workflow: bridgeWorkflow(describeEntry(graph, id)), agents: [], tools: [] }
});
const project: StudioProject = {
  name: "subgraphs-bridge-test", root: ROOT, source: "manifest", secretValues: [],
  entries: [bridgeEntry("nested", nested), bridgeEntry("plain", { schema: "langgraph-root/1", nodes: nodes("", ["__start__", "only", "__end__"]),
    edges: [edge("__start__", "only"), edge("only", "__end__")] }), bridgeEntry("undrawn", undefined)]
} as never;

const servers: StudioServerHandle[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  try { await Promise.all(servers.splice(0).map(server => server.close())); } finally { for (const store of stores.splice(0)) store.close(); }
});
async function start(): Promise<{ url: string; client: StudioClient }> {
  const devStore = await StudioDevStore.open({ location: path.join(mkdtempSync(path.join(ROOT, "store-")), "runs.sqlite") });
  stores.push(devStore);
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  servers.push(server);
  return { url: server.url, client: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
}
const get = (url: string, suffix: string) => fetch(`${url}${suffix}`, withStudioToken(TOKEN));
const namespaces = (body: StudioEntrySubgraphs) => body.subgraphs.map(item => item.namespace);

describe("Studio subgraphs route for a bridged LangGraph entry", () => {
  it("lists the compiled subgraphs the description drew: direct children, or every level with recurse=true", async () => {
    const { url } = await start();
    const shallow = await (await get(url, "/studio/v1/entries/nested/subgraphs")).json() as StudioEntrySubgraphs;
    expect(namespaces(shallow)).toEqual(["last", "side"]);
    const deep = await (await get(url, "/studio/v1/entries/nested/subgraphs?recurse=true")).json() as StudioEntrySubgraphs;
    expect(namespaces(deep)).toEqual(["last", "last:inner", "side"]);
    expect(deep.subgraphs.map(item => [item.parentNamespace, item.name, item.mode, item.workflowId, item.tools])).toEqual([
      [null, "last", "workflow", "last", []], ["last", "inner", "workflow", "last:inner", []], [null, "side", "workflow", "side", []]
    ]);
    // Every namespace is a node id of the graph route at full xray.
    const graph = await (await get(url, "/studio/v1/entries/nested/graph?xray=16")).json() as { nodes: { id: string; subgraph: unknown }[] };
    expect(namespaces(deep).sort()).toEqual(graph.nodes.filter(node => node.subgraph !== null).map(node => node.id).sort());
  });

  it("carries the schemas the entry described for each subgraph, and null for the rest", async () => {
    const { url } = await start();
    const deep = await (await get(url, "/studio/v1/entries/nested/subgraphs?recurse=true")).json() as StudioEntrySubgraphs;
    const langgraph = (schema: object) => ({ source: "langgraph", schema });
    expect(deep.subgraphs.find(item => item.namespace === "last")!.schemas).toEqual({
      input: langgraph({ title: "LastInput" }), output: langgraph({ title: "LastOutput" }), state: langgraph(stateSchema),
      config: langgraph({}), context: langgraph({ title: "Ctx", type: "object" })
    });
    // A member that is not a JSON object or is not a known name is dropped; the picture stays.
    expect(deep.subgraphs.find(item => item.namespace === "last:inner")!.schemas).toEqual({
      input: null, output: null, state: langgraph(stateSchema), config: null, context: null
    });
    expect(deep.subgraphs.find(item => item.namespace === "side")!.schemas).toEqual({ input: null, output: null, state: null, config: null, context: null });
    for (const suffix of ["", "?recurse=true", "/last", "/last%3Ainner?recurse=true"]) {
      const answer = await get(url, `/studio/v1/entries/nested/subgraphs${suffix}`);
      expect(checkResponse(studioOpenApiDocument(), "get", `/studio/v1/entries/nested/subgraphs${suffix}`, 200, answer.headers.get("content-type")!, await answer.text()).ok, suffix).toBe(true);
    }
  });

  it("selects one namespace by its qualified id, with its descendants only when recurse=true", async () => {
    const { url } = await start();
    expect(namespaces(await (await get(url, "/studio/v1/entries/nested/subgraphs/last")).json() as StudioEntrySubgraphs)).toEqual(["last"]);
    expect(namespaces(await (await get(url, "/studio/v1/entries/nested/subgraphs/last?recurse=true")).json() as StudioEntrySubgraphs)).toEqual(["last", "last:inner"]);
    expect(namespaces(await (await get(url, `/studio/v1/entries/nested/subgraphs/${encodeURIComponent("last:inner")}`)).json() as StudioEntrySubgraphs)).toEqual(["last:inner"]);
    expect((await get(url, "/studio/v1/entries/nested/subgraphs/inner")).status).toBe(404);
  });

  it("answers an empty list for a bridged entry with no drawn subgraph or no topology", async () => {
    const { url } = await start();
    for (const id of ["plain", "undrawn"]) {
      expect(await (await get(url, `/studio/v1/entries/${id}/subgraphs?recurse=true`)).json()).toMatchObject({ entryId: id, subgraphs: [] });
    }
  });
});

describe("bridge topology group schemas", () => {
  it("keeps only known members that are JSON objects, and leaves a group with none without a schemas member", () => {
    const groups = bridgeTopology(nested)!.groups!;
    expect(groups.map(group => [group.id, Object.keys(group.schemas ?? {}).sort()])).toEqual([["last", ["config", "context", "input", "output", "state"]], ["side", []]]);
    expect(groups[0]!.groups![0]!.schemas).toEqual({ state: stateSchema });
    expect(Object.hasOwn(groups[1]!, "schemas")).toBe(false);
  });

  it("leaves a schema out once the whole picture's schemas pass 4 MiB, and keeps the picture", () => {
    const big = { title: "x".repeat(1_000_000) };
    const wide = { ...nested, groups: nested.groups.map(group => ({ ...group, schemas: { input: big, output: big, state: big, config: big, context: big }, groups: undefined })) };
    const groups = bridgeTopology(wide)!.groups!;
    const kept = groups.flatMap(group => Object.keys(group.schemas ?? {}));
    expect(groups).toHaveLength(2);
    expect(kept.length).toBeLessThanOrEqual(4);
    expect(kept.length).toBeGreaterThan(0);
  });
});
