// A stateless run's answer on the LangGraph wire (POST /runs/wait and the `values` stream of POST /runs/stream) for a
// Python LangGraph bridge entry: the graph's own final values, as LangGraph Server returns them. A real serve front,
// Studio and worker run an installed Python LangGraph bridge entry; the expected values are LangGraph's own: the same
// graph runs under LangGraph with no Omega code involved (the oracle). Deterministic, no model calls.
// Opt in only on a provisioned runtime (OMEGA_CLOUD_PROCESS_TESTS and PYTHON naming a Python 3.12.3 venv's bin/python);
// projects stay under .omega.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: stateless Python LangGraph values through serve require OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace and a provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

// `steps` has a reducer, `note` is overwritten, `total` is only set by a later node, and `secret_free` is an input key
// no node touches: the graph's values hold all of them, Omega's node-output view does not.
const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    steps: Annotated[list[str], operator.add]
    note: str
    total: int
    carried: str

def first(state: State):
    return {"steps": ["first"], "note": "from first"}

def second(state: State):
    return {"steps": ["second"], "note": "from second", "total": len(state["steps"]) + 1}

builder = StateGraph(State)
builder.add_node("first", first)
builder.add_node("second", second)
builder.add_edge(START, "first")
builder.add_edge("first", "second")
builder.add_edge("second", END)
agent = builder.compile()

def stop(state: State):
    return {"steps": ["stop"]}

pause_builder = StateGraph(State)
pause_builder.add_node("stop", stop)
pause_builder.add_edge(START, "stop")
pause_builder.add_edge("stop", END)
paused = pause_builder.compile(interrupt_before=["stop"])
`;

// LangGraph alone: the same graph with no checkpointer; prints the final values of invoke().
const ORACLE = `import json, sys
sys.path.insert(0, sys.argv[1])
import graph
print(json.dumps(graph.agent.invoke(json.loads(sys.argv[2]))))
`;

const INPUT = { steps: ["input"], note: "", carried: "kept" };

interface Fixture {
  wire(method: string, route: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any; text: string }>;
  oracle(input: object): Record<string, unknown>;
  readonly token: string;
}

const python = (): string => process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");

async function withServer(test: (fixture: Fixture) => Promise<void>, options: { auth?: (token: string) => string; workflow?: boolean } = {}): Promise<void> {
  const interpreter = python();
  if (!path.isAbsolute(interpreter) || path.basename(path.dirname(interpreter)) !== "bin" ||
      !existsSync(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  const parent = path.join(REPO, ".omega", "stateless-values");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "python-stateless-"));
  let handle: AgentServerHandle | undefined;
  try {
    const env = {
      PATH: [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false",
      LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    try {
      execFileSync(interpreter, ["-I", "-B", "-c", "import sys, langgraph, langchain_core, aiosqlite; assert sys.version_info[:3] == (3, 12, 3), sys.version"],
        { cwd: root, env, timeout: 15_000, stdio: "pipe" });
    } catch (error) {
      throw new Error(`SETUP_ERROR: provisioned Python 3.12.3 and LangGraph dependencies required: ${String(error)}`);
    }
    await symlink(path.dirname(path.dirname(interpreter)), path.join(root, ".venv"), "dir");
    await cp(path.join(FIXTURE, "entries"), path.join(root, "entries"), { recursive: true });
    await writeFile(path.join(root, "graph.py"), GRAPH);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./graph.py:agent", paused: "./graph.py:paused" } }));
    const token = mintServeToken();
    if (options.auth !== undefined) await writeFile(path.join(root, "auth.mjs"), options.auth(token));
    const workflow = options.workflow === true;
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify(workflow
      ? { entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }] }
      : { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }], ...(options.auth === undefined ? {} : { auth: { path: "./auth.mjs:auth" } }) }));
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    expect(handle.project.entries.map(entry => [entry.id, entry.kind]).sort())
      .toEqual(workflow ? [["greet", "workflow"]] : [["chosen", "bridge"], ["paused", "bridge"]]);
    const url = handle.url;
    await test({
      token,
      wire: async (method, route, body, headers = { "x-api-key": token }) => {
        const response = await fetch(url + route, {
          method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000)
        });
        const text = await response.text();
        let json: any;
        try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
        return { status: response.status, json, text };
      },
      oracle: input => JSON.parse(execFileSync(interpreter, ["-I", "-B", "-c", ORACLE, root, JSON.stringify(input)],
        { cwd: root, env, timeout: 30_000, encoding: "utf8" }))
    });
  } finally {
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

function frames(text: string): Array<{ event: string; data: any }> {
  return text.split("\n\n").filter(block => block.trim() !== "" && !block.startsWith(":")).map(block => {
    const lines = block.split("\n");
    const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    return { event: field("event") ?? "message", data: JSON.parse(field("data") ?? "null") };
  });
}

/** Bridge bookkeeping that no LangGraph answer carries: native checkpoint ids, Omega's checkpoint wrapper and its keys. */
const BOOKKEEPING = /checkpoint_id|checkpointId|sdkCheckpoint|"bridge"|langgraphNative|workflowId|runtimeRunId/;

describe.skipIf(!ready)("a stateless run on a Python LangGraph bridge entry answers the graph's own values", () => {
  it("POST /runs/wait answers exactly the values LangGraph returns for the same graph", async () => {
    await withServer(async f => {
      const expected = f.oracle(INPUT);
      expect(expected).toEqual({ steps: ["input", "first", "second"], note: "from second", total: 3, carried: "kept" });
      const waited = await f.wire("POST", "/runs/wait", { assistant_id: "chosen", input: INPUT });
      expect(waited.status, waited.text).toBe(200);
      expect(waited.json).toEqual(expected);
      expect(waited.text).not.toMatch(BOOKKEEPING);
      // As the SDKs send it: an empty configurable, if_not_exists "create" and the usual stream modes.
      const sdk = await f.wire("POST", "/runs/wait", {
        assistant_id: "chosen", input: INPUT, config: { configurable: {} }, if_not_exists: "create", stream_mode: ["values", "updates"], stream_subgraphs: false, stream_resumable: false
      });
      expect(sdk.status, sdk.text).toBe(200);
      expect(sdk.json).toEqual(expected);
      // A stateless run creates no thread.
      expect((await f.wire("POST", "/threads/search", {})).json).toEqual([]);
    });
  }, 180_000);

  it("POST /runs/stream with stream_mode values ends with the values LangGraph returns", async () => {
    await withServer(async f => {
      const expected = f.oracle(INPUT);
      const streamed = await f.wire("POST", "/runs/stream", { assistant_id: "chosen", input: INPUT, stream_mode: ["values"] });
      expect(streamed.status, streamed.text).toBe(200);
      const events = frames(streamed.text);
      const values = events.filter(frame => frame.event === "values");
      expect(values.length).toBeGreaterThan(0);
      expect(values.at(-1)!.data).toEqual(expected);
      expect(events.map(frame => frame.event)).not.toContain("end");
      expect(events[0]).toMatchObject({ event: "metadata" });
      expect((events[0]!.data as { thread_id?: string }).thread_id).toBeUndefined();
      expect(streamed.text).not.toMatch(BOOKKEEPING);
    });
  }, 180_000);

  it("a Python run on a thread keeps answering the graph's values on /threads/{id}/runs/wait", async () => {
    await withServer(async f => {
      const expected = f.oracle(INPUT);
      const thread = await f.wire("POST", "/threads", {});
      expect(thread.status, thread.text).toBe(200);
      const waited = await f.wire("POST", `/threads/${thread.json.thread_id}/runs/wait`, { assistant_id: "chosen", input: INPUT });
      expect(waited.status, waited.text).toBe(200);
      expect(waited.json).toEqual(expected);
      expect(waited.text).not.toMatch(BOOKKEEPING);
    });
  }, 180_000);

  it("a non-Python entry keeps its answer on /runs/wait and /runs/stream", async () => {
    await withServer(async f => {
      const waited = await f.wire("POST", "/runs/wait", { assistant_id: "greet", input: { name: "Bo" } });
      expect(waited.status, waited.text).toBe(200);
      expect(JSON.stringify(waited.json)).toContain("Hello");
      const streamed = await f.wire("POST", "/runs/stream", { assistant_id: "greet", input: { name: "Cy" }, stream_mode: ["values", "updates"] });
      expect(streamed.status, streamed.text).toBe(200);
      const events = frames(streamed.text);
      expect(events.map(frame => frame.event)).not.toContain("end");
      expect(events.filter(frame => frame.event === "values" || frame.event === "updates").length).toBeGreaterThan(1);
    }, { workflow: true });
  }, 180_000);

  it("a caller the policy refuses gets the same fixed refusal, and no run starts", async () => {
    await withServer(async f => {
      const headers = { "x-api-key": "k" };
      for (const [route, body] of [["/runs/wait", { assistant_id: "chosen", input: INPUT }], ["/runs/stream", { assistant_id: "chosen", input: INPUT }]] as const) {
        const answer = await f.wire("POST", route, body, headers);
        expect(answer, route).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
        expect(answer.text).not.toContain("PRIVATE");
      }
      // The same caller may not read the run's values another way either.
      expect((await f.wire("POST", "/runs/wait", { assistant_id: "chosen", input: INPUT }, { "x-api-key": "wrong" })).status).toBe(401);
    }, { auth: () => `
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'k' ? { kind: 'user', id: 'u' } : undefined,
        auth: { '*': request => ['createRun', 'createRunStream', 'createRunBatch'].includes(request.operationId)
          ? { allow: false, status: 403, reason: 'PRIVATE policy text' } : { allow: true } }
      };
    ` });
  }, 180_000);
});
