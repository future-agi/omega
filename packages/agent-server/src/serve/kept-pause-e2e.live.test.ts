// K3-e2e (fi-security pre-GA): one end-to-end test of a kept stateless pause through startAgentServer with a real Python
// LangGraph bridge entry and a real project auth module. A stateless run (no thread, on_completion "delete" by default)
// pauses at interrupt() and is KEPT as a thread named by the run id, stamped with the creating decision's scope. Another
// workspace and another org cannot read, answer, cancel or delete it; the owner answers it by interrupt id and the run
// ends equal to LangGraph's own Command(resume), after which the child's checkpoints are gone. A stateless run accepted
// WITHOUT a stamp (K3e) is forgotten and ends refused: kept_pause_unscoped. Deterministic, no model calls.
// Opt in only on a provisioned cloud runtime (OMEGA_CLOUD_PROCESS_TESTS, Python 3.12.3 venv at PYTHON or $HOME/py312).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: kept stateless pause end to end through serve requires OMEGA_CLOUD_PROCESS_TESTS, Linux, built workspace and provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    steps: Annotated[list[str], operator.add]
    note: str

def before(state: State):
    return {"steps": ["before"]}

def ask(state: State):
    answer = interrupt({"question": "Approve?"})
    return {"steps": ["ask:" + str(answer)]}

def middle(state: State):
    return {"steps": ["middle:" + state.get("note", "")]}

def side(state: State):
    return {"steps": ["side"]}

ask_builder = StateGraph(State)
ask_builder.add_node("before", before)
ask_builder.add_node("ask", ask)
ask_builder.add_node("middle", middle)
ask_builder.add_node("side", side)
ask_builder.add_edge(START, "before")
ask_builder.add_edge("before", "ask")
ask_builder.add_edge("ask", "middle")
ask_builder.add_edge("middle", END)
ask_builder.add_edge("side", END)
ask_graph = ask_builder.compile()

def branch(name):
    def node(state: State):
        answer = interrupt({"branch": name})
        return {"steps": [name + ":" + str(answer)]}
    return node

pair_builder = StateGraph(State)
pair_builder.add_node("left", branch("left"))
pair_builder.add_node("right", branch("right"))
pair_builder.add_edge(START, "left")
pair_builder.add_edge(START, "right")
pair_builder.add_edge("left", END)
pair_builder.add_edge("right", END)
pair_graph = pair_builder.compile()

def first(state: State):
    return {"steps": ["first"]}

def finish(state: State):
    return {"steps": ["finish"]}

gate_builder = StateGraph(State)
gate_builder.add_node("first", first)
gate_builder.add_node("finish", finish)
gate_builder.add_edge(START, "first")
gate_builder.add_edge("first", "finish")
gate_builder.add_edge("finish", END)
gate_graph = gate_builder.compile(interrupt_before=["finish"])
`;

const ORACLE = `import json, sys
sys.path.insert(0, sys.argv[1])
import graph
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
spec = json.loads(sys.argv[2])
builder = getattr(graph, spec["graph"] + "_builder")
compiled = builder.compile(checkpointer=InMemorySaver(), **spec.get("compile", {}))
config = {"configurable": {"thread_id": "oracle"}}
compiled.invoke(spec["input"], config)
for step in spec["steps"]:
    pending = compiled.get_state(config).interrupts
    if "none" in step:
        value = None
    elif "byBranch" in step:
        value = Command(resume={item.id: step["byBranch"][item.value["branch"]] for item in pending if item.value["branch"] in step["byBranch"]},
                        **step.get("command", {}))
    else:
        value = Command(**step["command"])
    compiled.invoke(value, config)
print(json.dumps(compiled.get_state(config).values))
`;

// Three scoped users (alice: workspace A; bob: workspace B, same org; carol: workspace A of another org) and dave, whose
// create decision carries NO stamp. A create stamps the decision's scope; every other call is allowed only for the same scope.
const AUTH = `
const USERS = { alice: { workspace: 'ws-a', org: 'org-a' }, bob: { workspace: 'ws-b', org: 'org-a' }, carol: { workspace: 'ws-a', org: 'org-b' }, dave: { workspace: 'ws-a', org: 'org-a' } };
export const auth = {
  authenticate: ({ headers }) => ({ kind: 'user', id: Object.hasOwn(USERS, headers['x-fixture-user']) ? headers['x-fixture-user'] : 'alice' }),
  auth: { '*': request => {
    const scope = USERS[request.principal.id];
    if (request.resource === 'runs' && request.action === 'create') return request.principal.id === 'dave' ? { allow: true } : { allow: true, metadata: scope };
    if (request.principal.id === 'dave') return { allow: true };
    const context = request.resourceContext;
    if (!context || context.kind === 'unsupported') return { allow: true };
    if ((context.state === 'linked' || context.state === 'found') && Object.hasOwn(context.metadata, 'workspace') && context.metadata.workspace === scope.workspace
        && Object.hasOwn(context.metadata, 'org') && context.metadata.org === scope.org) return { allow: true };
    return { allow: false, status: 404, reason: 'Not found' };
  } }
};
`;

interface Fixture {
  call(user: string, method: string, route: string, body?: unknown): Promise<{ status: number; body: any }>;
  oracle(spec: object): Record<string, unknown>;
  checkpoints(threadId: string): number;
}

const python = (): string => process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
const COUNT = "import pathlib, sqlite3, sys\nn = 0\nfor p in pathlib.Path(sys.argv[1]).rglob('*'):\n    if p.suffix not in ('.sqlite', '.db', '.sqlite3'): continue\n    try:\n        c = sqlite3.connect('file:' + str(p) + '?mode=ro', uri=True)\n        n += c.execute('SELECT count(*) FROM checkpoints WHERE thread_id = ?', (sys.argv[2],)).fetchone()[0]\n    except Exception: pass\nprint(n)";

async function withServer(test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const interpreter = python();
  if (!path.isAbsolute(interpreter) || path.basename(path.dirname(interpreter)) !== "bin" ||
      !existsSync(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  const parent = path.join(REPO, ".omega", "k3-e2e");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "kept-pause-"));
  let handle: AgentServerHandle | undefined;
  try {
    const env = {
      PATH: [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false", LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    try {
      execFileSync(interpreter, ["-I", "-B", "-c", "import sys, langgraph, langchain_core, aiosqlite; assert sys.version_info[:3] == (3, 12, 3), sys.version"],
        { cwd: root, env, timeout: 15_000, stdio: "pipe" });
    } catch (error) {
      throw new Error(`SETUP_ERROR: provisioned Python 3.12.3 and LangGraph dependencies required: ${String(error)}`);
    }
    await symlink(path.dirname(path.dirname(interpreter)), path.join(root, ".venv"), "dir");
    await writeFile(path.join(root, "graph.py"), GRAPH);
    await writeFile(path.join(root, "auth.mjs"), AUTH);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { ask: "./graph.py:ask_graph" } }));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }], auth: { path: "./auth.mjs:auth" }
    }));
    const token = mintServeToken();
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    const url = handle.url;
    const call: Fixture["call"] = async (user, method, route, body) => {
      const response = await fetch(url + "/studio/v1" + route, {
        method, headers: { "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const text = await response.text();
      let value: unknown = text;
      try { value = JSON.parse(text); } catch { /* not JSON */ }
      return { status: response.status, body: value };
    };
    await test({
      call,
      oracle: spec => JSON.parse(execFileSync(interpreter, ["-I", "-B", "-c", ORACLE, root, JSON.stringify(spec)],
        { cwd: root, env, timeout: 30_000, encoding: "utf8" })),
      checkpoints: threadId => Number(execFileSync(interpreter, ["-I", "-B", "-c", COUNT.replaceAll("\\n", "\n"), path.join(root, ".omega"), threadId], { cwd: root, env, timeout: 15_000, encoding: "utf8" }).trim())
    });
  } finally {
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

const INPUT = { steps: ["input"], note: "" };
const stateless = (f: Fixture, user: string) => f.call(user, "POST", "/runs", { entry: "ask", input: INPUT });

describe.skipIf(!ready)("a kept stateless pause through omega serve, end to end", () => {
  it("K3-E2E-SCOPES: the owner's pause is a stamped thread; another workspace and another org cannot touch it; the owner answers it and the child's checkpoints go", async () => {
    await withServer(async f => {
      const created = await stateless(f, "alice");
      expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
      const run = created.body;
      expect(run.status, JSON.stringify(run)).toBe("waiting");
      // The pause is kept as a thread named by the run id, readable by its owner.
      expect((await f.call("alice", "GET", `/threads/${encodeURIComponent(run.id)}`)).status).toBe(200);
      expect(f.checkpoints(run.id), "the child keeps the paused thread's checkpoints").toBeGreaterThan(0);
      const checkpointId = (await f.call("alice", "GET", `/runs/${encodeURIComponent(run.id)}`)).body.lastCheckpointId as string;
      const before = f.checkpoints(run.id);
      for (const user of ["bob", "carol"]) {
        const label = (what: string) => `${user} ${what}`;
        expect([403, 404], label("read")).toContain((await f.call(user, "GET", `/threads/${encodeURIComponent(run.id)}`)).status);
        expect([403, 404], label("answer")).toContain((await f.call(user, "POST", `/runs/${encodeURIComponent(run.id)}/resume`, { checkpointId, command: { resume: { x: "nope" } } })).status);
        expect([403, 404], label("cancel")).toContain((await f.call(user, "POST", `/runs/${encodeURIComponent(run.id)}/cancel`, { action: "interrupt" })).status);
        expect([403, 404], label("delete")).toContain((await f.call(user, "DELETE", `/threads/${encodeURIComponent(run.id)}`)).status);
      }
      expect(f.checkpoints(run.id), "nothing changed in the child").toBe(before);
      // The owner answers by interrupt id; the final state is LangGraph's own, and the kept checkpoints are deleted.
      const rows = (await f.call("alice", "GET", `/interrupts?runId=${encodeURIComponent(run.id)}`)).body.interrupts;
      expect(rows).toHaveLength(1);
      const resolved = await f.call("alice", "POST", `/interrupts/${rows[0].id}/resolve`, { decision: "answer", answer: "approved-by-human" });
      expect(resolved.status, JSON.stringify(resolved.body)).toBeLessThan(300);
      expect(resolved.body.run.status).toBe("succeeded");
      const expected = f.oracle({ graph: "ask", input: INPUT, steps: [{ command: { resume: "approved-by-human" } }] });
      expect((await f.call("alice", "GET", `/runs/${encodeURIComponent(run.id)}`)).body.output).toEqual(expected);
      expect(f.checkpoints(run.id), "answering deletes the kept pause's checkpoints").toBe(0);
    });
  }, 180_000);

  it("K3-E2E-UNSTAMPED: a stateless run accepted without a stamp is forgotten and ends failed refused: kept_pause_unscoped, with no thread", async () => {
    await withServer(async f => {
      const created = await stateless(f, "dave");
      expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
      const id = created.body.id as string;
      let view = (await f.call("dave", "GET", `/runs/${encodeURIComponent(id)}`)).body;
      for (let index = 0; index < 100 && view.status === "waiting"; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
        view = (await f.call("dave", "GET", `/runs/${encodeURIComponent(id)}`)).body;
      }
      expect(view.status).toBe("failed");
      expect(view.output).toEqual({ error: "refused: kept_pause_unscoped" });
      expect((await f.call("dave", "GET", `/threads/${encodeURIComponent(id)}`)).status, "no thread row").toBe(404);
      for (let index = 0; index < 50 && f.checkpoints(id) !== 0; index += 1) await new Promise(resolve => setTimeout(resolve, 100));
      expect(f.checkpoints(id), "the child forgot the pause").toBe(0);
    });
  }, 180_000);
});
