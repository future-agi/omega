// A Python LangGraph entry streamed through the LangGraph wire: no frame carries the bridge's native checkpoint id, at any depth,
// in `debug` and `checkpoints` streams, on a thread, stateless, and after a resume. get_state/get_history keep their own ids.
// Deterministic, no model calls.
// Cloud-only: OMEGA_CLOUD_PROCESS_TESTS and LANGGRAPH_STATELESS_VENV (the prepared LangGraph venv). Absence is NOT_RUN.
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
if (!ready) console.info("NOT_RUN: Python LangGraph debug frames through serve require OMEGA_CLOUD_PROCESS_TESTS, Linux and LANGGRAPH_STATELESS_VENV");

const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    log: Annotated[list[str], operator.add]

def step(state):
    return {"log": ["step"]}

def ask(state):
    answer = interrupt("need")
    return {"log": ["answer:" + str(answer)]}

leaf = StateGraph(State)
leaf.add_node("work", step)
leaf.add_node("ask", ask)
leaf.add_edge(START, "work")
leaf.add_edge("work", "ask")
leaf.add_edge("ask", END)

root = StateGraph(State)
root.add_node("first", step)
root.add_node("sub", leaf.compile())
root.add_edge(START, "first")
root.add_edge("first", "sub")
root.add_edge("sub", END)
nested = root.compile()

plain = StateGraph(State)
plain.add_node("only", step)
plain.add_edge(START, "only")
plain.add_edge("only", END)
flat = plain.compile()
`;

interface Frame { readonly event: string; readonly data: any }
function frames(text: string): Frame[] {
  return text.split("\n\n").filter(block => block.trim() !== "" && !block.startsWith(":")).map(block => {
    const lines = block.split("\n");
    const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    return { event: field("event") ?? "message", data: JSON.parse(field("data") ?? "null") };
  });
}

const NATIVE_KEYS = new Set(["checkpoint_id", "parent_checkpoint_id", "checkpoint_map"]);
/** Every key path, at any depth, that names a native checkpoint id. */
function nativeIdPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => nativeIdPaths(item, `${prefix}[${index}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => [...(NATIVE_KEYS.has(key) ? [`${prefix}.${key}`] : []), ...nativeIdPaths(item, `${prefix}.${key}`)]);
}

interface Fixture {
  call(method: string, route: string, body?: unknown): Promise<{ status: number; json: any; text: string }>;
  stream(route: string, body: unknown): Promise<Frame[]>;
}

async function withServer(test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const prepared = path.resolve(venv!);
  const interpreter = path.join(prepared, "bin", "python");
  if (!existsSync(interpreter)) throw new Error("SETUP_ERROR: LANGGRAPH_STATELESS_VENV must contain bin/python");
  const parent = path.join(REPO, ".omega", "wire-debug-native-id");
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
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { nested: "./graph.py:nested", flat: "./graph.py:flat" } }));
    const token = mintServeToken();
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    const url = handle.url;
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(url + route, {
        method, headers: { "x-api-key": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(90_000)
      });
      const text = await response.text();
      let json: any;
      try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
      return { status: response.status, json, text };
    };
    await test({
      call,
      stream: async (route, body) => {
        const answer = await call("POST", route, body);
        expect(answer.status, answer.text).toBe(200);
        return frames(answer.text);
      }
    });
  } finally {
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

const MODES = ["debug", "checkpoints", "values"];
describe.skipIf(!ready)("a Python LangGraph entry's debug and checkpoints frames", () => {
  it("WIRE-DEBUG-NO-NATIVE-CHECKPOINT-ID: thread, stateless and after a resume, no frame carries a native checkpoint id at any depth", { timeout: 240_000 }, async () => {
    await withServer(async f => {
      const created = await f.call("POST", "/threads", {});
      expect(created.status, created.text).toBe(200);
      const thread = created.json.thread_id as string;
      const first = await f.stream(`/threads/${thread}/runs/stream`, { assistant_id: "nested", input: { log: [] }, stream_mode: MODES, stream_subgraphs: true });
      const resumed = await f.stream(`/threads/${thread}/runs/stream`, { assistant_id: "nested", command: { resume: "yes" }, stream_mode: MODES, stream_subgraphs: true });
      const stateless = await f.stream("/runs/stream", { assistant_id: "flat", input: { log: [] }, stream_mode: MODES });
      for (const [label, list] of [["thread", first], ["resume", resumed], ["stateless", stateless]] as const) {
        expect(list.some(frame => frame.event.startsWith("debug")), `${label} has debug frames`).toBe(true);
        expect(list.some(frame => frame.event.startsWith("checkpoints")), `${label} has checkpoints frames`).toBe(true);
        for (const frame of list) expect(nativeIdPaths(frame.data), `${label} ${frame.event}`).toEqual([]);
      }
      // The state routes keep the checkpoint ids a client sends back.
      const state = await f.call("GET", `/threads/${thread}/state`);
      expect(state.status, state.text).toBe(200);
      expect(typeof state.json.checkpoint?.checkpoint_id ?? state.json.config?.configurable?.checkpoint_id).toBe("string");
      const history = await f.call("POST", `/threads/${thread}/history`, { limit: 10 });
      expect(history.status, history.text).toBe(200);
      expect(history.json.length).toBeGreaterThan(0);
      expect(typeof history.json[0].checkpoint.checkpoint_id).toBe("string");
    });
  });
});
