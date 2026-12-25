// Row 14: Python LangGraph interrupts through the omega serve HTTP API, end to end. A real serve front, Studio and worker
// run an installed Python LangGraph bridge entry; every call goes through `/studio/v1` with the serve token, nothing
// reaches into Studio internals. Each graph's expected output is LangGraph's own: the same graph.py runs under
// LangGraph with an in-memory saver and the same answers or Command (the oracle), with no Omega code involved.
// Deterministic, no model calls. Opt in only on a provisioned cloud runtime; projects stay under .omega.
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
if (!ready) console.info("NOT_RUN: row14 Python LangGraph interrupts through serve require OMEGA_CLOUD_PROCESS_TESTS, Linux, built workspace and provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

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

// LangGraph alone: compile the same builder with an in-memory saver, run to the pause, then resume with each step's
// value. A step is { command } (Command(**command), with a goto of { node, input } as a Send and pairs as tuples), { byBranch, command? } (resume keyed by the pending interrupt
// ids, each answered by its {"branch": name} value), or { none: true } (a breakpoint's plain continuation).
// Prints the final state values.
const ORACLE = `import json, sys
sys.path.insert(0, sys.argv[1])
import graph
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command, Send
spec = json.loads(sys.argv[2])
def native(key, part):
    if key == "update" and isinstance(part, list):
        return [tuple(pair) for pair in part]
    if key == "goto" and isinstance(part, list):
        return [native(key, item) for item in part]
    return Send(part["node"], part["input"]) if key == "goto" and isinstance(part, dict) else part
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
        value = Command(**{key: native(key, part) for key, part in step["command"].items()})
    compiled.invoke(value, config)
print(json.dumps(compiled.get_state(config).values))
`;

// LangGraph alone, for a thread's history: the same builder with an in-memory saver, run to the pause, optionally given an
// update_state, optionally resumed with each step's Command; prints get_state_history (newest first) as source, step, next, values.
const HISTORY_ORACLE = `import json, sys
sys.path.insert(0, sys.argv[1])
import graph
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
spec = json.loads(sys.argv[2])
compiled = getattr(graph, spec["graph"] + "_builder").compile(checkpointer=InMemorySaver())
config = {"configurable": {"thread_id": "oracle"}}
compiled.invoke(spec["input"], config)
if "update" in spec:
    compiled.update_state(config, spec["update"])
for command in spec.get("resume", []):
    compiled.invoke(Command(**command), config)
print(json.dumps([{"source": s.metadata["source"], "step": s.metadata["step"], "next": list(s.next), "values": s.values} for s in compiled.get_state_history(config)]))
`;

interface Fixture {
  call(method: string, route: string, body?: unknown, expectOk?: boolean): Promise<{ status: number; body: any }>;
  oracle(spec: object): Record<string, unknown>;
  /** LangGraph's own get_state_history of the same graph, newest first, as { source, step, next, values } rows. */
  historyOracle(spec: object): Array<{ source: string; step: number; next: string[]; values: Record<string, unknown> }>;
  waitingRun(entry: string, input: object): Promise<{ run: any; rows: any[] }>;
  /** A LangGraph-wire call (the mount at the server root), as langgraph_sdk sends it: x-api-key, JSON body. */
  wire(method: string, route: string, body?: unknown, key?: string, headers?: Record<string, string>): Promise<{ status: number; json: any; text: string }>;
  /** A LangGraph thread whose newest run waits at the graph's interrupt(), started over the wire. */
  wireWaiting(assistant: string, key?: string): Promise<{ threadId: string; runId: string; pause: Record<string, unknown> }>;
  readonly token: string;
}

const python = (): string => process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");

async function withServer(test: (fixture: Fixture) => Promise<void>, options: { auth?: (token: string) => string } = {}): Promise<void> {
  const interpreter = python();
  if (!path.isAbsolute(interpreter) || path.basename(path.dirname(interpreter)) !== "bin" ||
      !existsSync(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  const parent = path.join(REPO, ".omega", "row14");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "python-interrupts-"));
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
    await writeFile(path.join(root, "graph.py"), GRAPH);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({
      graphs: { ask: "./graph.py:ask_graph", pair: "./graph.py:pair_graph", gate: "./graph.py:gate_graph" }
    }));
    const token = mintServeToken();
    if (options.auth !== undefined) await writeFile(path.join(root, "auth.mjs"), options.auth(token));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }], ...(options.auth === undefined ? {} : { auth: { path: "./auth.mjs:auth" } })
    }));
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    expect(handle.project.entries.map(entry => [entry.id, entry.kind, entry.framework, entry.state]).sort()).toEqual([
      ["ask", "bridge", "langgraph", "native"], ["gate", "bridge", "langgraph", "native"], ["pair", "bridge", "langgraph", "native"]
    ]);
    const url = handle.url;
    const call: Fixture["call"] = async (method, route, body, expectOk = true) => {
      // Synchronous (no Prefer: respond-async): a run, resume or decision answers once the run stops executing again.
      const send = () => fetch(url + "/studio/v1" + route, {
        method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      // A read may meet a kept-alive socket the server just closed (ECONNRESET under load): a GET is safe to send again.
      const response = await send().catch((error: unknown) => {
        if (method !== "GET" || (error as { cause?: { code?: string } }).cause?.code !== "ECONNRESET") throw error;
        return send();
      });
      const value = await response.json();
      if (expectOk) expect(response.ok, `${method} ${route}: ${JSON.stringify(value)}`).toBe(true);
      return { status: response.status, body: value };
    };
    const wire: Fixture["wire"] = async (method, route, body, key = token, headers = {}) => {
      const response = await fetch(url + route, {
        method, headers: { "x-api-key": key, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000)
      });
      const text = await response.text();
      let json: any;
      try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
      return { status: response.status, json, text };
    };
    await test({
      call, wire, token,
      wireWaiting: async (assistant, key = token) => {
        const thread = await wire("POST", "/threads", {}, key);
        expect(thread.status, thread.text).toBe(200);
        const started = await wire("POST", `/threads/${thread.json.thread_id}/runs/wait`, { assistant_id: assistant, input: INPUT }, key);
        expect(started.status, started.text).toBe(200);
        // LangGraph's wait answers the pause itself: `__interrupt__` holds each pending interrupt's id and value (found by the real-client walk).
        expect(started.json.__interrupt__, started.text).toEqual(expect.arrayContaining([expect.objectContaining({ id: expect.any(String), value: expect.anything() })]));
        const runs = await wire("GET", `/threads/${thread.json.thread_id}/runs`, undefined, key);
        expect(runs.json, runs.text).toMatchObject([{ status: "interrupted" }]);
        return { threadId: thread.json.thread_id, runId: runs.json[0].run_id, pause: started.json };
      },
      oracle: spec => JSON.parse(execFileSync(interpreter, ["-I", "-B", "-c", ORACLE, root, JSON.stringify(spec)],
        { cwd: root, env, timeout: 30_000, encoding: "utf8" })),
      historyOracle: spec => JSON.parse(execFileSync(interpreter, ["-I", "-B", "-c", HISTORY_ORACLE, root, JSON.stringify(spec)],
        { cwd: root, env, timeout: 30_000, encoding: "utf8" })),
      waitingRun: async (entry, input) => {
        const thread = (await call("POST", "/threads", { entryId: entry })).body;
        const run = (await call("POST", `/threads/${thread.id}/runs`, { entry, input })).body;
        expect(run.status, JSON.stringify(run)).toBe("waiting");
        return { run, rows: (await call("GET", `/interrupts?runId=${encodeURIComponent(run.id)}`)).body.interrupts };
      }
    });
  } finally {
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

const INPUT = { steps: ["input"], note: "" };
const pending = async (f: Fixture, runId: string) => (await f.call("GET", `/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts;
const runOf = async (f: Fixture, runId: string) => (await f.call("GET", `/runs/${encodeURIComponent(runId)}`)).body;

describe.skipIf(!ready)("row14 Python LangGraph interrupts through the omega serve API", () => {
  it("listInterrupts shows a Python interrupt() with its value, and resolveInterrupt resumes the graph with the answer applied", async () => {
    await withServer(async f => {
      const { run, rows } = await f.waitingRun("ask", INPUT);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ runId: run.id, entryId: "ask", kind: "wait", status: "pending",
        input: { question: "Approve?" }, decisions: ["answer"], breakpoint: null });
      expect((await f.call("GET", `/interrupts/${rows[0].id}`)).body).toMatchObject({ id: rows[0].id, input: { question: "Approve?" } });
      const resolved = (await f.call("POST", `/interrupts/${rows[0].id}/resolve`, { decision: "answer", answer: "approved-by-human" })).body;
      expect(resolved.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "answer", answer: "approved-by-human" } });
      expect(resolved.run.status).toBe("succeeded");
      const expected = f.oracle({ graph: "ask", input: INPUT, steps: [{ command: { resume: "approved-by-human" } }] });
      expect(expected).toEqual({ steps: ["input", "before", "ask:approved-by-human", "middle:"], note: "" });
      expect((await runOf(f, run.id)).output).toEqual(expected);
      expect(await pending(f, run.id)).toEqual([]);
    });
  }, 120_000);

  it("several interrupts in one step list one row per interrupt id and resolve by id, one at a time or in one batch", async () => {
    await withServer(async f => {
      const answers = { left: "L", right: { ok: true } } as const;
      const expected = f.oracle({ graph: "pair", input: INPUT, steps: [{ byBranch: answers }] });
      // One batch: both ids answered in one resume.
      const batch = await f.waitingRun("pair", INPUT);
      expect(batch.rows.map(row => [row.kind, row.input]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
        .toEqual([["wait", { branch: "left" }], ["wait", { branch: "right" }]]);
      expect(new Set(batch.rows.map(row => row.key)).size).toBe(2);
      const byBranch = (rows: any[], name: "left" | "right") => rows.find(row => row.input.branch === name);
      const receipts = (await f.call("POST", "/interrupts/resolve", { resolutions: [
        { interruptId: byBranch(batch.rows, "right").id, decision: "answer", answer: answers.right },
        { interruptId: byBranch(batch.rows, "left").id, decision: "answer", answer: answers.left }
      ] })).body.receipts;
      expect(receipts).toHaveLength(2);
      const done = await runOf(f, batch.run.id);
      expect(done.status).toBe("succeeded");
      expect(done.output).toEqual(expected);
      // One at a time: answering the right id leaves the left one pending, then the left id completes the run.
      const single = await f.waitingRun("pair", INPUT);
      const right = (await f.call("POST", `/interrupts/${byBranch(single.rows, "right").id}/resolve`, { decision: "answer", answer: answers.right })).body;
      expect(right.run.status).toBe("waiting");
      const left = await pending(f, single.run.id);
      expect(left).toMatchObject([{ kind: "wait", status: "pending", input: { branch: "left" } }]);
      const last = (await f.call("POST", `/interrupts/${left[0].id}/resolve`, { decision: "answer", answer: answers.left })).body;
      expect(last.run.status).toBe("succeeded");
      expect((await runOf(f, single.run.id)).output).toEqual(f.oracle({ graph: "pair", input: INPUT,
        steps: [{ byBranch: { right: answers.right } }, { byBranch: { left: answers.left } }] }));
    });
  }, 120_000);

  it("a compiled breakpoint shows as a breakpoint and Continue resumes it", async () => {
    await withServer(async f => {
      const { run, rows } = await f.waitingRun("gate", INPUT);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "breakpoint", nodeId: "finish", decisions: ["continue"], status: "pending",
        breakpoint: { before: ["finish"], after: [], nextNodeIds: ["finish"] } });
      expect((await f.call("POST", `/interrupts/${rows[0].id}/resolve`, { decision: "answer", answer: "no" }, false)).status).toBe(422);
      const resolved = (await f.call("POST", `/interrupts/${rows[0].id}/resolve`, { decision: "continue" })).body;
      expect(resolved.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "continue" } });
      expect(resolved.run.status).toBe("succeeded");
      expect((await runOf(f, run.id)).output).toEqual(f.oracle({ graph: "gate", input: INPUT, steps: [{ none: true }] }));
    });
  }, 120_000);

  it("resumeRun answers a Python interrupt() through its workflowResumes key, as Command(resume=...)", async () => {
    await withServer(async f => {
      const { run, rows } = await f.waitingRun("ask", INPUT);
      const resumed = (await f.call("POST", `/runs/${run.id}/resume`, {
        checkpointId: rows[0].checkpointId, metadata: { workflowResumes: { [rows[0].key]: "by-resume" } }
      })).body;
      expect(resumed.status).toBe("succeeded");
      expect(resumed.output).toEqual(f.oracle({ graph: "ask", input: INPUT, steps: [{ command: { resume: "by-resume" } }] }));
      expect((await f.call("GET", `/interrupts/${rows[0].id}`)).body).toMatchObject({ status: "resolved", resolution: { decision: "answer", answer: "by-resume" } });
    });
  }, 120_000);

  it("resumeRun with a LangGraph Command (resume, update, goto) behaves as LangGraph does", async () => {
    await withServer(async f => {
      const cases = [
        { resume: "yes", update: { note: "edited" } },
        { resume: "yes", goto: "side" },
        { resume: { __omega_command__: "an ordinary answer" }, update: { note: "both" }, goto: ["side"] }
      ];
      for (const command of cases) {
        const { run, rows } = await f.waitingRun("ask", INPUT);
        const resumed = (await f.call("POST", `/runs/${run.id}/resume`, { checkpointId: rows[0].checkpointId, command })).body;
        expect(resumed.status, JSON.stringify(command)).toBe("succeeded");
        expect(resumed.output, JSON.stringify(command)).toEqual(f.oracle({ graph: "ask", input: INPUT, steps: [{ command }] }));
        expect((await f.call("GET", `/interrupts/${rows[0].id}`)).body).toMatchObject({ status: "resolved", resolution: { decision: "answer", answer: command.resume } });
      }
      // Several pending interrupts: resume is the map of pending interrupt ids, as LangGraph's Command(resume={id: ...}).
      const { run, rows } = await f.waitingRun("pair", INPUT);
      const resume = Object.fromEntries(rows.map(row => [row.key.slice("langgraph:id:".length), `${row.input.branch}!`]));
      const resumed = (await f.call("POST", `/runs/${run.id}/resume`, { checkpointId: rows[0].checkpointId, command: { resume, update: { note: "n" } } })).body;
      expect(resumed.status, JSON.stringify(resumed)).toBe("succeeded");
      expect(resumed.output).toEqual(f.oracle({ graph: "pair", input: INPUT,
        steps: [{ byBranch: { left: "left!", right: "right!" }, command: { update: { note: "n" } } }] }));
    });
  }, 120_000);

  it("resumeRun refuses a Command it cannot apply before dispatching anything, and the run keeps waiting", async () => {
    await withServer(async f => {
      const { run, rows } = await f.waitingRun("ask", INPUT);
      // The request's shape is the parser's (400); a command beside a control bag is the run's check (409).
      const refused: Array<[Record<string, unknown>, number]> = [
        [{ checkpointId: rows[0].checkpointId, command: {} }, 400],
        [{ checkpointId: rows[0].checkpointId, command: { resume: null } }, 400],
        [{ checkpointId: rows[0].checkpointId, command: { update: "note" } }, 400],
        [{ checkpointId: rows[0].checkpointId, command: { goto: [] } }, 400],
        [{ checkpointId: rows[0].checkpointId, command: { graph: "PARENT", resume: "x" } }, 400],
        [{ checkpointId: rows[0].checkpointId, command: { resume: "x" }, metadata: { workflowResumes: { [rows[0].key]: "y" } } }, 409]
      ];
      for (const [body, status] of refused) {
        const answer = await f.call("POST", `/runs/${run.id}/resume`, body, false);
        expect(answer.status, JSON.stringify([body, answer.body])).toBe(status);
      }
      // The pair graph describes its topology, so a goto naming no node of it is refused before dispatch.
      const pair = await f.waitingRun("pair", INPUT);
      for (const goto of ["nowhere", ["left", "__end__"]]) {
        const answer = await f.call("POST", `/runs/${pair.run.id}/resume`, { checkpointId: pair.rows[0].checkpointId, command: { goto } }, false);
        expect(answer.status, JSON.stringify(answer.body)).toBe(409);
      }
      expect((await runOf(f, pair.run.id)).status).toBe("waiting");
      const gate = await f.waitingRun("gate", INPUT);
      const atBreakpoint = await f.call("POST", `/runs/${gate.run.id}/resume`, { checkpointId: gate.rows[0].checkpointId, command: { goto: "first" } }, false);
      expect(atBreakpoint.status, JSON.stringify(atBreakpoint.body)).toBe(409);
      expect((await runOf(f, run.id)).status).toBe("waiting");
      expect((await runOf(f, gate.run.id)).status).toBe("waiting");
      expect(await pending(f, run.id)).toMatchObject([{ id: rows[0].id, status: "pending" }]);
    });
  }, 120_000);
});

/** SSE frames of a finished LangGraph stream, in order. */
function sse(text: string): Array<{ event: string; data: any }> {
  return text.split("\n\n").filter(block => block.trim() !== "" && !block.startsWith(":")).map(block => {
    const lines = block.split("\n");
    const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    return { event: field("event") ?? "message", data: JSON.parse(field("data") ?? "null") };
  });
}
const DETAIL = (status: number) => ({ detail: ({ 403: "Forbidden", 404: "Not Found", 409: "Conflict", 422: "Unprocessable Entity" } as Record<number, string>)[status] });

describe.skipIf(!ready)("row14 LangGraph wire: runs with a LangGraph command resume the thread's waiting interrupt", () => {
  const pausedChannels = { steps: ["input", "before"], note: "" };
  const approve = { id: expect.any(String), value: { question: "Approve?" } };

  it("WB04 threaded runs.wait returns channel values and the pending interrupt together", async () => {
    await withServer(async f => {
      const { pause } = await f.wireWaiting("ask");
      expect(pause).toEqual({ ...pausedChannels, __interrupt__: [approve] });
    });
  }, 120_000);

  it("WB06 runs.join returns channel values and the same interrupt before resume", async () => {
    await withServer(async f => {
      const { pause, threadId, runId } = await f.wireWaiting("ask");
      const joined = await f.wire("GET", `/threads/${threadId}/runs/${runId}/join`);
      expect(joined.status, joined.text).toBe(200);
      expect(joined.json).toEqual({ ...pausedChannels, __interrupt__: [approve] });
      expect(joined.json.__interrupt__).toEqual(pause.__interrupt__);
    });
  }, 120_000);

  it("runs/wait, runs (background) and runs/stream with command resume, update and goto behave as LangGraph does", async () => {
    await withServer(async f => {
      // runs.wait with Command(resume, update).
      const command = { resume: "yes", update: { note: "edited" } };
      const waited = await f.wireWaiting("ask");
      const resumed = await f.wire("POST", `/threads/${waited.threadId}/runs/wait`, { assistant_id: "ask", command });
      expect(resumed.status, resumed.text).toBe(200);
      const expected = f.oracle({ graph: "ask", input: INPUT, steps: [{ command }] });
      expect((await runOf(f, waited.runId))).toMatchObject({ status: "succeeded", output: expected });
      // `/runs/wait` answers Omega's checkpoint state (mounts/langgraph README fidelity limits), never the failed-run error.
      expect(resumed.json).not.toHaveProperty("__error__");
      // runs.stream with Command(resume, goto): only what ran after the resume, in LangGraph SSE shape.
      const goto = { resume: "yes", goto: "side" };
      const streamed = await f.wireWaiting("ask");
      const answer = await f.wire("POST", `/threads/${streamed.threadId}/runs/stream`, { assistant_id: "ask", command: goto, stream_mode: ["updates"] });
      expect(answer.status, answer.text).toBe(200);
      const frames = sse(answer.text);
      expect(frames[0]).toEqual({ event: "metadata", data: { run_id: streamed.runId, thread_id: streamed.threadId } });
      expect(frames.map(frame => frame.event)).not.toContain("end");
      const nodes = frames.filter(frame => frame.event === "updates").flatMap(frame => Object.keys(frame.data ?? {}));
      expect(nodes, answer.text).toContain("side");
      expect(nodes, answer.text).not.toContain("before");
      expect((await runOf(f, streamed.runId))).toMatchObject({ status: "succeeded", output: f.oracle({ graph: "ask", input: INPUT, steps: [{ command: goto }] }) });
      // A goto in the Send form, alone and in a list, and an update as pairs.
      for (const command of [
        { resume: "yes", goto: { node: "side", input: {} } },
        { resume: "yes", goto: ["side", { node: "side", input: { note: "sent" } }] },
        { resume: "yes", update: [["note", "pairs"], ["steps", ["extra"]]] }
      ]) {
        const { threadId, runId } = await f.wireWaiting("ask");
        const taken = await f.wire("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "ask", command });
        expect(taken.status, taken.text).toBe(200);
        expect(await runOf(f, runId), JSON.stringify(command)).toMatchObject({ status: "succeeded", output: f.oracle({ graph: "ask", input: INPUT, steps: [{ command }] }) });
      }
      // runs.create (background) with resume keyed by interrupt id, then join.
      const pair = await f.wireWaiting("pair");
      const rows = await pending(f, pair.runId);
      const resume = Object.fromEntries(rows.map((row: any) => [row.key.slice("langgraph:id:".length), `${row.input.branch}!`]));
      const created = await f.wire("POST", `/threads/${pair.threadId}/runs`, { assistant_id: "pair", command: { resume, update: { note: "n" } } });
      expect(created.status, created.text).toBe(200);
      expect(created.json).toMatchObject({ run_id: pair.runId, thread_id: pair.threadId, assistant_id: "pair" });
      expect((await f.wire("GET", `/threads/${pair.threadId}/runs/${pair.runId}/join`)).status).toBe(200);
      expect((await runOf(f, pair.runId))).toMatchObject({ status: "succeeded",
        output: f.oracle({ graph: "pair", input: INPUT, steps: [{ byBranch: { left: "left!", right: "right!" }, command: { update: { note: "n" } } }] }) });
    });
  }, 240_000);

  it("refuses a command with no waiting interrupt (409), a form it cannot carry (422) and one the run cannot apply (409), each a fixed {detail}", async () => {
    await withServer(async f => {
      const empty = await f.wire("POST", "/threads", {});
      expect(await f.wire("POST", `/threads/${empty.json.thread_id}/runs/wait`, { assistant_id: "ask", command: { resume: "x" } }))
        .toMatchObject({ status: 409, json: DETAIL(409) });
      const { threadId, runId } = await f.wireWaiting("ask");
      for (const body of [
        { assistant_id: "ask", command: { resume: "x" }, input: { steps: [] } },
        { assistant_id: "ask", command: { graph: "PARENT", resume: "x" } },
        { assistant_id: "ask", command: { resume: "x" }, metadata: { m: 1 } },
        { assistant_id: "ask", command: { resume: "x" }, interrupt_before: ["middle"] },
        { assistant_id: "ask", command: "resume" }
      ]) {
        expect(await f.wire("POST", `/threads/${threadId}/runs/wait`, body), JSON.stringify(body)).toMatchObject({ status: 422, json: { detail: "Invalid LangGraph request" } });
      }
      // Studio's resume keeps no Idempotency-Key: a command start that sends one is refused, never resumed as if a retry were safe.
      expect(await f.wire("POST", `/threads/${threadId}/runs`, { assistant_id: "ask", command: { resume: "x" } }, f.token, { "idempotency-key": "k-1" }))
        .toMatchObject({ status: 422, json: DETAIL(422) });
      // Another graph's assistant than the waiting run's is a conflict.
      expect(await f.wire("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "pair", command: { resume: "x" } })).toMatchObject({ status: 409, json: DETAIL(409) });
      expect((await runOf(f, runId)).status).toBe("waiting");
      // Studio's own refusal keeps its status: the pair graph describes its topology, so a goto to no node of it is refused before dispatch.
      const pair = await f.wireWaiting("pair");
      expect(await f.wire("POST", `/threads/${pair.threadId}/runs/wait`, { assistant_id: "pair", command: { goto: "nowhere" } })).toMatchObject({ status: 409, json: DETAIL(409) });
      expect((await runOf(f, pair.runId)).status).toBe("waiting");
    });
  }, 240_000);

  it("authorizes a command as resumeRun on the waiting run, and its update as updateThreadState on the thread", async () => {
    await withServer(async f => {
      const { threadId, runId } = await f.wireWaiting("ask");
      // bob may start runs but not resume this one; carol may resume but not write state.
      expect(await f.wire("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "ask", command: { resume: "b" } }, "bob-key"))
        .toMatchObject({ status: 404, json: DETAIL(404) });
      expect(await f.wire("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "ask", command: { resume: "c", update: { note: "c" } } }, "carol-key"))
        .toMatchObject({ status: 403, json: DETAIL(403) });
      // dave may resume but not join: /runs/wait is refused before anything is resumed.
      expect(await f.wire("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "ask", command: { resume: "d" } }, "dave-key"))
        .toMatchObject({ status: 404, json: DETAIL(404) });
      expect((await runOf(f, runId)).status).toBe("waiting");
      expect((await f.wire("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "ask", command: { resume: "c" } }, "carol-key")).status).toBe(200);
      expect((await runOf(f, runId))).toMatchObject({ status: "succeeded", output: f.oracle({ graph: "ask", input: INPUT, steps: [{ command: { resume: "c" } }] }) });
    }, { auth: token => `
      const users = { ${JSON.stringify(token)}: "alice", "bob-key": "bob", "carol-key": "carol", "dave-key": "dave" };
      export const auth = {
        authenticate: ({ headers }) => { const key = headers["x-api-key"] ?? String(headers.authorization ?? "").replace(/^Bearer /, ""); const id = users[key]; return id ? { kind: "user", id } : undefined; },
        auth: { "*": request => {
          const user = request.principal.id;
          if (user === "bob" && request.operationId === "resumeRun") return { allow: false, status: 403, reason: "bob may not resume" };
          if (user === "carol" && request.operationId === "updateThreadState") return { allow: false, status: 403, reason: "carol may not write state" };
          if (user === "dave" && request.operationId === "joinRun") return { allow: false, status: 403, reason: "dave may not join" };
          return { allow: true };
        } }
      };
    ` });
  }, 240_000);
});

describe.skipIf(!ready)("row14 LangGraph wire: what a real RemoteGraph sends for a resume, and the decisions a command is refused by", () => {
  // Bodies captured from Python langgraph 1.2.22 (langgraph-sdk 0.4.14) and JavaScript @langchain/langgraph 1.7.5 (sdk 1.17.0): see langgraph-wire-config.test.ts.
  const PY_RESUME = { assistant_id: "ask", command: { resume: "yes", goto: [] }, config: { configurable: {} }, stream_mode: ["values", "updates"], stream_subgraphs: false, stream_resumable: false, if_not_exists: "create" };
  const JS_RESUME = { assistant_id: "ask", command: { lg_name: "Command", resume: "yes", goto: [] }, config: { tags: [], metadata: { thread_id: "t" }, configurable: {}, recursion_limit: 25 },
    stream_mode: ["values", "updates"], stream_subgraphs: false, if_not_exists: "create" };

  it("resumes a waiting interrupt with the exact command and config a Python and a JavaScript RemoteGraph send", async () => {
    await withServer(async f => {
      const py = await f.wireWaiting("ask");
      const waited = await f.wire("POST", `/threads/${py.threadId}/runs/wait`, PY_RESUME);
      expect(waited.status, waited.text).toBe(200);
      expect(await runOf(f, py.runId)).toMatchObject({ status: "succeeded", output: f.oracle({ graph: "ask", input: INPUT, steps: [{ command: { resume: "yes" } }] }) });
      const js = await f.wireWaiting("ask");
      const streamed = await f.wire("POST", `/threads/${js.threadId}/runs/stream`, JS_RESUME);
      expect(streamed.status, streamed.text).toBe(200);
      expect(sse(streamed.text).map(frame => frame.event)).not.toContain("end");
      expect(await runOf(f, js.runId)).toMatchObject({ status: "succeeded", output: f.oracle({ graph: "ask", input: INPUT, steps: [{ command: { resume: "yes" } }] }) });
    });
  }, 240_000);

  it("refuses an Idempotency-Key on a command start on /runs/wait and /runs/stream before anything is resumed", async () => {
    await withServer(async f => {
      const { threadId, runId } = await f.wireWaiting("ask");
      for (const route of ["runs/wait", "runs/stream"]) {
        expect(await f.wire("POST", `/threads/${threadId}/${route}`, { assistant_id: "ask", command: { resume: "x" } }, f.token, { "idempotency-key": "k-1" }), route)
          .toMatchObject({ status: 422, json: DETAIL(422) });
      }
      expect((await runOf(f, runId)).status).toBe("waiting");
    });
  }, 240_000);

  it("decides listThreadRuns, resumeRun and streamRun before a command resumes anything, on /runs, /runs/wait and /runs/stream", async () => {
    await withServer(async f => {
      const { threadId, runId } = await f.wireWaiting("ask");
      const body = { assistant_id: "ask", command: { resume: "z" } };
      // eve may not list the thread's runs; bob may not resume; frank may not stream. Each is refused with the fixed 404 and nothing runs.
      expect(await f.wire("POST", `/threads/${threadId}/runs/wait`, body, "eve-key")).toMatchObject({ status: 404, json: DETAIL(404) });
      expect(await f.wire("POST", `/threads/${threadId}/runs`, body, "bob-key")).toMatchObject({ status: 404, json: DETAIL(404) });
      expect(await f.wire("POST", `/threads/${threadId}/runs/stream`, body, "frank-key")).toMatchObject({ status: 404, json: DETAIL(404) });
      expect((await runOf(f, runId)).status).toBe("waiting");
      expect((await f.wire("POST", `/threads/${threadId}/runs`, body)).status).toBe(200);
    }, { auth: token => `
      const users = { ${JSON.stringify(token)}: "alice", "bob-key": "bob", "eve-key": "eve", "frank-key": "frank" };
      const denied = { bob: "resumeRun", eve: "listThreadRuns", frank: "streamRun" };
      export const auth = {
        authenticate: ({ headers }) => { const key = headers["x-api-key"] ?? String(headers.authorization ?? "").replace(/^Bearer /, ""); const id = users[key]; return id ? { kind: "user", id } : undefined; },
        auth: { "*": request => request.operationId === denied[request.principal.id] ? { allow: false, status: 403, reason: "denied" } : { allow: true } }
      };
    ` });
  }, 240_000);
});

describe.skipIf(!ready)("row14 LangGraph wire: a thread's history lists each checkpoint once, as LangGraph's does", () => {
  const WIRE_HISTORY_KEYS = (rows: any[]) => rows.map(row => ({ source: row.metadata.source, step: row.metadata.step, next: row.next, values: row.values }));
  const history = async (f: Fixture, threadId: string, body: object = { limit: 10 }) => {
    const answer = await f.wire("POST", `/threads/${threadId}/history`, body);
    expect(answer.status, answer.text).toBe(200);
    return answer.json as any[];
  };
  const checkpointId = (row: any): string => row.checkpoint.checkpoint_id;

  it("after update_state: the same checkpoints in the same order and sources, one update checkpoint, ids that are distinct and chained", async () => {
    await withServer(async f => {
      const { threadId } = await f.wireWaiting("ask");
      const updated = await f.wire("POST", `/threads/${threadId}/state`, { values: { note: "edited" } });
      expect(updated.status, updated.text).toBe(200);
      const rows = await history(f, threadId);
      const expected = f.historyOracle({ graph: "ask", input: INPUT, update: { note: "edited" } });
      expect(expected.map(row => row.source)).toEqual(["update", "loop", "loop", "input"]);
      expect(WIRE_HISTORY_KEYS(rows)).toEqual(expected);
      expect(new Set(rows.map(checkpointId)).size).toBe(rows.length);
      // The checkpoint update_state answered is the newest listed, and each row's parent is the row after it.
      expect(checkpointId(rows[0])).toBe(updated.json.checkpoint.checkpoint_id);
      rows.slice(0, -1).forEach((row, index) => expect(row.parent_checkpoint?.checkpoint_id, `row ${index}`).toBe(checkpointId(rows[index + 1])));
    });
  }, 240_000);

  it("after a resume: a step the resume records again is listed once", async () => {
    await withServer(async f => {
      const { threadId } = await f.wireWaiting("ask");
      const resumed = await f.wire("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "ask", command: { resume: "yes" } });
      expect(resumed.status, resumed.text).toBe(200);
      const rows = await history(f, threadId);
      expect(WIRE_HISTORY_KEYS(rows)).toEqual(f.historyOracle({ graph: "ask", input: INPUT, resume: [{ resume: "yes" }] }));
      expect(new Set(rows.map(checkpointId)).size).toBe(rows.length);
    });
  }, 240_000);

  it("limit counts checkpoints, and before pages without repeating one; a metadata filter finds one row", async () => {
    await withServer(async f => {
      const { threadId } = await f.wireWaiting("ask");
      expect((await f.wire("POST", `/threads/${threadId}/state`, { values: { note: "edited" } })).status).toBe(200);
      const expected = f.historyOracle({ graph: "ask", input: INPUT, update: { note: "edited" } });
      const first = await history(f, threadId, { limit: 2 });
      expect(WIRE_HISTORY_KEYS(first)).toEqual(expected.slice(0, 2));
      expect(new Set(first.map(checkpointId)).size).toBe(2);
      const second = await history(f, threadId, { limit: 2, before: { checkpoint_id: checkpointId(first[1]) } });
      expect(WIRE_HISTORY_KEYS(second)).toEqual(expected.slice(2, 4));
      expect(await history(f, threadId, { limit: 1 })).toHaveLength(1);
      const updates = await history(f, threadId, { limit: 10, metadata: { source: "update" } });
      expect(WIRE_HISTORY_KEYS(updates)).toEqual([expected[0]]);
    });
  }, 240_000);
});

describe.skipIf(!ready)("row14 LangGraph wire: run objects carry metadata and kwargs, as LangGraph's do", () => {
  const runsOf = async (f: Fixture, threadId: string) => {
    const listed = await f.wire("GET", `/threads/${threadId}/runs`);
    expect(listed.status, listed.text).toBe(200);
    return listed.json as any[];
  };

  it("the create answer, the list, the get and a run after its resume carry the caller's metadata, the graph and assistant ids, and the request", async () => {
    await withServer(async f => {
      const thread = (await f.wire("POST", "/threads", {})).json.thread_id as string;
      const body = { assistant_id: "ask", input: INPUT, metadata: { k: "v" }, config: { recursion_limit: 30, configurable: { api_key: "sk-secret" } } };
      const started = await f.wire("POST", `/threads/${thread}/runs/wait`, body);
      expect(started.status, started.text).toBe(200);
      const [listed] = await runsOf(f, thread);
      expect(listed.metadata).toEqual({ graph_id: "ask", assistant_id: "ask", k: "v" });
      expect(listed.kwargs).toEqual({ input: INPUT, config: { recursion_limit: 30 }, durability: expect.any(String) });
      expect(JSON.stringify(listed)).not.toContain("sk-secret");
      const got = await f.wire("GET", `/threads/${thread}/runs/${listed.run_id}`);
      expect(got.json).toMatchObject({ metadata: listed.metadata, kwargs: listed.kwargs });
      // A resume continues the run; the run keeps the metadata and request it was started with, and none of Omega's own.
      expect((await f.wire("POST", `/threads/${thread}/runs/wait`, { assistant_id: "ask", command: { resume: "yes" } })).status).toBe(200);
      const [resumed] = await runsOf(f, thread);
      expect(resumed.metadata).toEqual({ graph_id: "ask", assistant_id: "ask", k: "v" });
      expect(resumed.kwargs).toMatchObject({ input: INPUT });
      // The create answer (a background run on a fresh thread) has the same fields.
      const other = (await f.wire("POST", "/threads", {})).json.thread_id as string;
      const created = await f.wire("POST", `/threads/${other}/runs`, { assistant_id: "ask", input: INPUT, metadata: { k2: "v2" } });
      expect(created.status, created.text).toBe(200);
      expect(created.json).toMatchObject({ metadata: { graph_id: "ask", assistant_id: "ask", k2: "v2" }, kwargs: { input: INPUT } });
    });
  }, 240_000);
});
