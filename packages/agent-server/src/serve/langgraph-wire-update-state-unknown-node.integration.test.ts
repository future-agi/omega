// update_state with an as_node the graph does not declare, through the real serve front, Studio, worker and an installed
// Python LangGraph bridge entry: 400 {"detail":"Node does not exist"} after a finished run and on a fresh thread, where the
// reference (langgraph-api 0.18.4) answers 400 "Node <name> does not exist" (the name is not echoed here, by design).
// Opt in only on a provisioned runtime (OMEGA_CLOUD_PROCESS_TESTS and PYTHON naming a Python 3.12.3 venv's bin/python);
// projects stay under .omega. A skipped run is NOT_RUN, never a pass.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: update_state with an undeclared as_node through serve requires OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace and a provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

def first(state: State):
    return {"steps": ["first"]}

def second(state: State):
    return {"steps": ["second"]}

builder = StateGraph(State)
builder.add_node("first", first)
builder.add_node("second", second)
builder.add_edge(START, "first")
builder.add_edge("first", "second")
builder.add_edge("second", END)
agent = builder.compile()
`;

interface Fixture {
  wire(method: string, route: string, body?: unknown): Promise<{ status: number; json: any; text: string }>;
  /** Every row of every table of every SQLite file under the project (the venv link is not followed), as text. */
  rows(): Promise<string>;
}

async function sqliteFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  // A lock directory the server is writing can go between the listing and its read: a vanished directory holds no file.
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
  for (const entry of entries) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await sqliteFiles(at));
    else if (entry.isFile() && /\.(sqlite|db)$/.test(entry.name)) found.push(at);
  }
  return found;
}
function rowsOf(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name));
    return JSON.stringify(Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM "${table}"`).all()])),
      (_, value) => typeof value === "bigint" ? String(value) : value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value);
  } finally { db.close(); }
}
const python = (): string => process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");

async function withServer(test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const interpreter = python();
  if (!path.isAbsolute(interpreter) || path.basename(path.dirname(interpreter)) !== "bin" ||
      !existsSync(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  const parent = path.join(REPO, ".omega", "update-state-unknown-node");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "python-"));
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
    await cp(path.join(FIXTURE, "entries"), path.join(root, "entries"), { recursive: true });
    await writeFile(path.join(root, "graph.py"), GRAPH);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./graph.py:agent" } }));
    const token = mintServeToken();
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    const url = handle.url;
    await test({
      rows: async () => (await sqliteFiles(root)).map(file => `${path.relative(root, file)}:${rowsOf(file)}`).join("\n"),
      wire: async (method, route, body) => {
        const response = await fetch(url + route, {
          method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "x-api-key": token },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000)
        });
        const text = await response.text();
        let json: any;
        try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
        return { status: response.status, json, text };
      }
    });
  } finally {
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

describe.skipIf(!ready)("LG-WIRE-UNKNOWN-NODE-400: update_state with an undeclared as_node on a Python LangGraph bridge entry", () => {
  it("answers 400 with the fixed detail after a finished run and on a fresh thread", async () => {
    await withServer(async f => {
      const ran = await f.wire("POST", "/threads", {});
      expect(ran.status, ran.text).toBe(200);
      const run = await f.wire("POST", `/threads/${ran.json.thread_id}/runs/wait`, { assistant_id: "chosen", input: { steps: ["input"] } });
      expect(run.status, run.text).toBe(200);
      const after = await f.wire("POST", `/threads/${ran.json.thread_id}/state`, { values: { steps: ["manual"] }, as_node: "synthetic-undeclared-node" });
      expect(after.status, after.text).toBe(400);
      expect(after.json).toEqual({ detail: "Node does not exist" });
      expect(after.text).not.toContain("synthetic-undeclared-node");

      const fresh = await f.wire("POST", "/threads", { graph_id: "chosen" });
      expect(fresh.status, fresh.text).toBe(200);
      const empty = await f.wire("POST", `/threads/${fresh.json.thread_id}/state`, { values: { steps: ["manual"] }, as_node: "synthetic-undeclared-node" });
      expect(empty.status, empty.text).toBe(400);
      expect(empty.json).toEqual({ detail: "Node does not exist" });
      expect(empty.text).not.toContain("synthetic-undeclared-node");
    });
  }, 240_000);

  it("keeps an undeclared key at 422 and takes a declared node", async () => {
    await withServer(async f => {
      const thread = await f.wire("POST", "/threads", {});
      expect(thread.status, thread.text).toBe(200);
      const run = await f.wire("POST", `/threads/${thread.json.thread_id}/runs/wait`, { assistant_id: "chosen", input: { steps: ["input"] } });
      expect(run.status, run.text).toBe(200);
      const key = await f.wire("POST", `/threads/${thread.json.thread_id}/state`, { values: { synthetic_undeclared_key: 1 }, as_node: "first" });
      expect(key.status, key.text).toBe(422);
      const declared = await f.wire("POST", `/threads/${thread.json.thread_id}/state`, { values: { steps: ["manual"] }, as_node: "first" });
      expect(declared.status, declared.text).toBe(200);
    });
  }, 240_000);

  // The bridge decides an undeclared node after Studio recorded the attempt's run: after the 400 nothing of the attempt is kept.
  it("STATE-UPDATE-UNKNOWN-NODE-NO-RECORD: after the 400 no run, lineage or receipt row holds the raw name, and no failed run is recorded", async () => {
    await withServer(async f => {
      const raw = "synthetic-undeclared-node-zq";
      const ran = await f.wire("POST", "/threads", {});
      const run = await f.wire("POST", `/threads/${ran.json.thread_id}/runs/wait`, { assistant_id: "chosen", input: { steps: ["input"] } });
      expect(run.status, run.text).toBe(200);
      const fresh = await f.wire("POST", "/threads", { graph_id: "chosen" });
      for (const thread of [ran.json.thread_id as string, fresh.json.thread_id as string]) {
        const before = await f.wire("GET", `/threads/${thread}/runs`);
        const refused = await f.wire("POST", `/threads/${thread}/state`, { values: { steps: ["manual"] }, as_node: raw });
        expect(refused.status, refused.text).toBe(400);
        expect(refused.json).toEqual({ detail: "Node does not exist" });
        const after = await f.wire("GET", `/threads/${thread}/runs`);
        expect(after.json, thread).toEqual(before.json);
        expect(after.json.filter((item: { status: string }) => item.status === "error")).toEqual([]);
      }
      const rows = await f.rows();
      expect(rows).toContain("studio_runs");
      expect(rows).not.toContain(raw);
      const declared = await f.wire("POST", `/threads/${ran.json.thread_id}/state`, { values: { steps: ["manual"] }, as_node: "first" });
      expect(declared.status, declared.text).toBe(200);
    });
  }, 240_000);
});
