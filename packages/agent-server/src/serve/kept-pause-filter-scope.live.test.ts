// A stateless run by a filter-scoped caller that ends in a kept pause (real Python LangGraph bridge entry, real auth module).
// The pause's thread carries the caller's stamp, which satisfies its filter: the same caller resumes it, a caller with other
// filter values gets the hidden 404 on the resume and on reads, and a caller whose stamp is outside its filter is refused up front.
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
if (!ready) console.info("NOT_RUN: filter-scoped kept stateless pause requires OMEGA_CLOUD_PROCESS_TESTS, Linux, built workspace and provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");
const REASON = "A scoped caller's new thread must be stamped for its scope.";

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

builder = StateGraph(State)
builder.add_node("before", before)
builder.add_node("ask", ask)
builder.add_edge(START, "before")
builder.add_edge("before", "ask")
builder.add_edge("ask", END)
ask_graph = builder.compile()
`;

// alice and alice2: filter owner=alice, stamp owner=alice. bob: filter owner=bob, stamp owner=bob. mallory: filter owner=alice, stamp owner=bob.
// Every create stamps the caller's metadata; every other call carries the caller's filter (matched by the server on a by-id operation).
const AUTH = `
const OWNER = { alice: 'alice', alice2: 'alice', bob: 'bob', mallory: 'alice' };
export const auth = {
  authenticate: ({ headers }) => ({ kind: 'user', id: Object.hasOwn(OWNER, headers['x-fixture-user']) ? headers['x-fixture-user'] : 'alice' }),
  auth: { '*': request => {
    const user = request.principal.id;
    const filter = { owner: OWNER[user] };
    if (user === 'mallory' && request.resource === 'runs' && request.action === 'create') return { allow: true, filter, metadata: { owner: 'bob' } };
    if (request.resource === 'runs' && request.action === 'create') return { allow: true, filter, metadata: filter };
    return { allow: true, filter };
  } }
};
`;

interface Fixture {
  call(user: string, method: string, route: string, body?: unknown): Promise<{ status: number; body: any }>;
}
const python = (): string => process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");

async function withServer(test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const interpreter = python();
  if (!path.isAbsolute(interpreter) || path.basename(path.dirname(interpreter)) !== "bin" ||
      !existsSync(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  const parent = path.join(REPO, ".omega", "k3-e2e");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "kept-filter-"));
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
    handle = await startAgentServer({ projectPath: root, port: 0, token: mintServeToken(), storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    const url = handle.url;
    await test({
      call: async (user, method, route, body) => {
        const response = await fetch(url + "/studio/v1" + route, {
          method, headers: { "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        const text = await response.text();
        let value: unknown = text;
        try { value = JSON.parse(text); } catch { /* not JSON */ }
        return { status: response.status, body: value };
      }
    });
  } finally {
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

const INPUT = { steps: ["input"], note: "" };
const stateless = (f: Fixture, user: string, route = "/runs") => f.call(user, "POST", route, { entry: "ask", input: INPUT });

describe.skipIf(!ready)("a filter-scoped caller's kept stateless pause", () => {
  it("the same filtered caller with the satisfying stamp resumes it; another filtered caller gets the hidden 404 on the resume and on reads", async () => {
    await withServer(async f => {
      const created = await stateless(f, "alice");
      expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
      const run = created.body;
      expect(run.status, JSON.stringify(run)).toBe("waiting");
      const id = encodeURIComponent(run.id);
      expect((await f.call("alice", "GET", `/threads/${id}`)).body.metadata?.owner, "the kept pause thread carries the stamp").toBe("alice");
      const checkpointId = (await f.call("alice", "GET", `/runs/${id}`)).body.lastCheckpointId as string;
      // Another filtered caller (other filter values): hidden, 404, on every read and on the resume.
      for (const read of [`/threads/${id}`, `/runs/${id}`, `/interrupts?runId=${id}`]) {
        const response = await f.call("bob", "GET", read);
        if (read.startsWith("/interrupts")) expect(JSON.stringify(response.body), "bob sees no interrupt").not.toContain(run.id);
        else expect(response.status, `bob GET ${read}`).toBe(404);
      }
      const hidden = await f.call("bob", "POST", `/runs/${id}/resume`, { checkpointId, command: { resume: { x: "nope" } } });
      expect(hidden.status, JSON.stringify(hidden.body)).toBe(404);
      expect((await f.call("alice", "GET", `/runs/${id}`)).body.status, "bob's resume changed nothing").toBe("waiting");
      // A second caller with the same filter values and the satisfying stamp resumes it.
      const resumed = await f.call("alice2", "POST", `/runs/${id}/resume`, { checkpointId, command: { resume: "approved" } });
      expect(resumed.status, JSON.stringify(resumed.body)).toBeLessThan(300);
    });
  }, 180_000);

  it("a stamp outside the caller's filter is refused 403 up front: no run, no kept pause", async () => {
    await withServer(async f => {
      for (const route of ["/runs", "/runs/stream"]) {
        const refused = await stateless(f, "mallory", route);
        expect(refused.status, `${route} ${JSON.stringify(refused.body)}`).toBe(403);
        expect(JSON.stringify(refused.body)).toContain(REASON);
      }
      const runs = (await f.call("alice", "GET", "/runs")).body as { runs?: unknown[] } | unknown[];
      expect(Array.isArray(runs) ? runs : runs.runs ?? [], "no run exists").toEqual([]);
    });
  }, 180_000);
});
