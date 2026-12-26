// GET /assistants/{id}/subgraphs[/{namespace}] on the LangGraph wire against a real Python LangGraph entry: each answer is
// compared with the answer LangGraph's own Pregel.get_subgraphs and graph schemas give for the same graph (the oracle runs
// the same graph.py in a separate interpreter with no Omega code). Deterministic, no model calls.
// Cloud-only: OMEGA_CLOUD_PROCESS_TESTS and LANGGRAPH_STATELESS_VENV (the prepared LangGraph venv). Absence is NOT_RUN.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const venv = process.env.LANGGRAPH_STATELESS_VENV;
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux" && venv !== undefined;
if (!ready) console.info("NOT_RUN: Python LangGraph assistant subgraphs through serve require OMEGA_CLOUD_PROCESS_TESTS, Linux and LANGGRAPH_STATELESS_VENV");

const GRAPH = `import operator
from dataclasses import dataclass
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class Item(TypedDict):
    n: int
    log: Annotated[list[str], operator.add]

class State(TypedDict):
    n: int
    log: Annotated[list[str], operator.add]

class Out(TypedDict):
    n: int

@dataclass
class Ctx:
    region: str = "eu"

def step(state):
    return {"log": ["step"]}

leaf = StateGraph(Item)
leaf.add_node("work", step)
leaf.add_edge(START, "work")
leaf.add_edge("work", END)

mid = StateGraph(State, output_schema=Out, context_schema=Ctx)
mid.add_node("a", step)
mid.add_node("inner", leaf.compile())
mid.add_edge(START, "a")
mid.add_edge("a", "inner")
mid.add_edge("inner", END)

side = StateGraph(Item)
side.add_node("work", step)
side.add_edge(START, "work")
side.add_edge("work", END)

root_builder = StateGraph(State)
root_builder.add_node("first", step)
root_builder.add_node("last", mid.compile())
root_builder.add_node("side", side.compile())
root_builder.add_edge(START, "first")
root_builder.add_edge("first", "last")
root_builder.add_edge("last", "side")
root_builder.add_edge("side", END)
nested_graph = root_builder.compile()

flat_builder = StateGraph(State)
flat_builder.add_node("only", step)
flat_builder.add_edge(START, "only")
flat_builder.add_edge("only", END)
flat_graph = flat_builder.compile()
`;

// LangGraph alone: Pregel.get_subgraphs, then each subgraph's schemas as langgraph_api's assistants route renders them
// (input, output, state: one optional field per state channel, config: the configurable model, context).
const ORACLE = `import json, sys
sys.path.insert(0, sys.argv[1])
import graph
from typing import Any
from pydantic import TypeAdapter, create_model

spec = json.loads(sys.argv[2])
root = getattr(graph, spec["graph"])

def state_schema(sub):
    fields = {}
    for key in sub.stream_channels_list:
        kind = sub.channels[key].UpdateType
        try:
            TypeAdapter(kind).json_schema()
            fields[key] = (kind, None)
        except Exception:
            fields[key] = (Any, None)
    return create_model(sub.get_name("State"), **fields).model_json_schema()

def config_schema(sub):
    fields = getattr(sub.config_schema(), "model_fields", None) or {}
    if "configurable" not in fields:
        return {}
    schema = TypeAdapter(fields["configurable"].annotation).json_schema()
    for key in ("__pregel_checkpointer", "__pregel_store", "checkpoint_id", "checkpoint_ns", "thread_id"):
        schema.get("properties", {}).pop(key, None)
    if getattr(getattr(sub, "config_type", None), "__name__", None) is not None:
        schema["title"] = sub.config_type.__name__
    return schema

def schemas(sub):
    return {"input_schema": sub.get_input_jsonschema(), "output_schema": sub.get_output_jsonschema(), "state_schema": state_schema(sub),
            "config_schema": config_schema(sub), "context_schema": sub.get_context_jsonschema()}

if "xray" in spec:
    drawn = root.get_graph(xray=spec["xray"]).to_json()
    print(json.dumps({"nodes": sorted(node["id"] for node in drawn["nodes"]), "edges": sorted([edge["source"], edge["target"]] for edge in drawn["edges"]),
                      "conditional": any("conditional" in edge for edge in drawn["edges"])}))
    sys.exit(0)

print(json.dumps({name: schemas(sub) for name, sub in root.get_subgraphs(namespace=spec.get("namespace"), recurse=spec.get("recurse", False))}))
`;

interface Fixture {
  wire(route: string, key?: string): Promise<{ status: number; json: any; text: string }>;
  oracle(spec: { graph: string; namespace?: string; recurse?: boolean; xray?: boolean | number }): Record<string, any>;
}

async function withServer(test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const prepared = path.resolve(venv!);
  const interpreter = path.join(prepared, "bin", "python");
  if (!existsSync(interpreter)) throw new Error("SETUP_ERROR: LANGGRAPH_STATELESS_VENV must contain bin/python");
  const parent = path.join(REPO, ".omega", "wire-subgraphs");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "project-"));
  let handle: AgentServerHandle | undefined;
  try {
    const env = {
      PATH: [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false", LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    await symlink(prepared, path.join(root, ".venv"), "dir");
    await writeFile(path.join(root, "graph.py"), GRAPH);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { nested: "./graph.py:nested_graph", flat: "./graph.py:flat_graph" } }));
    const token = mintServeToken();
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    expect(handle.project.entries.map(entry => [entry.id, entry.kind, entry.framework]).sort()).toEqual([["flat", "bridge", "langgraph"], ["nested", "bridge", "langgraph"]]);
    const url = handle.url;
    await test({
      wire: async (route, key = token) => {
        const response = await fetch(url + route, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(60_000) });
        const text = await response.text();
        let json: any;
        try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
        return { status: response.status, json, text };
      },
      oracle: spec => JSON.parse(execFileSync(interpreter, ["-I", "-B", "-c", ORACLE, root, JSON.stringify(spec)],
        { cwd: root, env, timeout: 30_000, encoding: "utf8" }))
    });
  } finally {
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

describe.skipIf(!ready)("GET /assistants/{id}/subgraphs on a Python LangGraph entry", () => {
  it("answers the same namespaces and schemas as LangGraph, direct children by default and every level with recurse", async () => {
    await withServer(async f => {
      const shallow = f.oracle({ graph: "nested_graph" });
      expect(Object.keys(shallow)).toEqual(["last", "side"]);
      const answer = await f.wire("/assistants/nested/subgraphs");
      expect(answer.status, answer.text).toBe(200);
      expect(answer.json).toEqual(shallow);
      expect(Object.keys(answer.json)).toEqual(["last", "side"]);

      const deep = f.oracle({ graph: "nested_graph", recurse: true });
      expect(Object.keys(deep)).toEqual(["last", "last|inner", "side"]);
      for (const value of ["true", "True"]) {
        const recursed = await f.wire(`/assistants/nested/subgraphs?recurse=${value}`);
        expect(recursed.status, recursed.text).toBe(200);
        expect(recursed.json).toEqual(deep);
        expect(Object.keys(recursed.json)).toEqual(["last", "last|inner", "side"]);
      }
      expect((await f.wire("/assistants/nested/subgraphs?recurse=false")).json).toEqual(shallow);
      // The schemas are the subgraph's own, not its parent's: the middle graph's context and output are told apart from the root's.
      expect(deep.last).toMatchObject({ output_schema: { title: "Out" }, context_schema: { title: "Ctx" } });
    });
  });

  it("answers one subgraph by namespace, nested ones only with recurse, and {} for a namespace that names nothing", async () => {
    await withServer(async f => {
      for (const [namespace, recurse] of [["last", false], ["last", true], ["side", false], ["last|inner", true], ["last|inner", false], ["nope", true], ["inner", true], ["last|nope", true]] as const) {
        const expected = f.oracle({ graph: "nested_graph", namespace, recurse });
        const answer = await f.wire(`/assistants/nested/subgraphs/${encodeURIComponent(namespace)}?recurse=${recurse}`);
        expect(answer.status, `${namespace} ${recurse}: ${answer.text}`).toBe(200);
        expect(answer.json, `${namespace} recurse=${recurse}`).toEqual(expected);
      }
      expect(Object.keys((await f.wire(`/assistants/nested/subgraphs/${encodeURIComponent("last|inner")}?recurse=true`)).json)).toEqual(["last|inner"]);
      expect((await f.wire("/assistants/nested/subgraphs/last")).json).toEqual(f.oracle({ graph: "nested_graph", namespace: "last" }));
    });
  });

  it("answers {} for an entry with no subgraph, as LangGraph does, and refuses an unknown assistant and a bad query as before", async () => {
    await withServer(async f => {
      expect(f.oracle({ graph: "flat_graph", recurse: true })).toEqual({});
      expect(await f.wire("/assistants/flat/subgraphs?recurse=true")).toMatchObject({ status: 200, json: {} });
      expect(await f.wire("/assistants/flat/subgraphs/anything")).toMatchObject({ status: 200, json: {} });
      expect(await f.wire("/assistants/missing/subgraphs")).toMatchObject({ status: 404, json: { detail: "Assistant missing not found" } });
      expect((await f.wire("/assistants/nested/subgraphs?recurse=maybe")).status).toBe(422);
      expect((await f.wire("/assistants/nested/subgraphs", "not-the-token")).status).toBe(401);
    });
  });
});

describe.skipIf(!ready)("GET /assistants/{id}/graph on a Python LangGraph entry", () => {
  it("WIRE-XRAY-ORACLE: draws the nodes and edges LangGraph's own get_graph(xray) draws, at every depth", async () => {
    await withServer(async f => {
      for (const [query, xray] of [["true", true], ["1", 1], ["2", 2], ["false", false]] as const) {
        const expected = f.oracle({ graph: "nested_graph", xray });
        const answer = await f.wire(`/assistants/nested/graph?xray=${query}`);
        expect(answer.status, `${query}: ${answer.text}`).toBe(200);
        expect(answer.json.nodes.map((node: any) => node.id).sort(), `xray=${query} nodes`).toEqual(expected.nodes);
        expect(answer.json.edges.map((edge: any) => [edge.source, edge.target]).sort(), `xray=${query} edges`).toEqual(expected.edges);
        expect(answer.json.edges.some((edge: any) => Object.hasOwn(edge, "conditional")), `xray=${query} conditional`).toBe(expected.conditional);
      }
      expect(f.oracle({ graph: "nested_graph", xray: true }).nodes).toContain("last:inner:work");
    });
  });
});
