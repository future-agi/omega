// Restoring a deleted tracing project under a langgraph.json `auth.path` (a langgraph_sdk.Auth). A restore undoes a delete, so
// omega serve asks it as a projects delete: with no projects delete handler, the projects write handler decides it, over a
// global allow. Real omega serve and the installed bridge worker; needs OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace
// and a provisioned Python venv with the LangGraph fixture pins (PYTHON or $HOME/py312/bin/python). No model calls.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const SCRATCH = path.join(REPO, ".omega", "lgjson-auth-restore");
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: LangGraph restore rows require OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace and a provisioned Python venv (PYTHON or $HOME/py312/bin/python)");

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const GRAPH = `from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int

def step(state: State):
    return {"total": state.get("total", 0) + 1}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
`;

// A global allow; the handlers each row adds decide projects.
const HEAD = `from langgraph_sdk import Auth

auth = Auth()

@auth.authenticate
async def authenticate(authorization: str | None):
    if authorization in ("Bearer alice", "Bearer bob"):
        return authorization.split(" ")[1]
    raise Auth.exceptions.HTTPException(status_code=401, detail="who are you")

@auth.on
async def everyone(ctx, value):
    return None
`;
const onHandler = (name: string, resource: string, action: string, body: string) =>
  `\n@auth.on(resources=${JSON.stringify(resource)}, actions=${JSON.stringify(action)})\nasync def ${name}(ctx, value):\n${body}\n`;
const ALLOW = "    return None";
const DENY_BOB = `    if ctx.user.identity == "bob":
        return False
    return None`;

function provisionedPython(): string {
  const python = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
  if (!path.isAbsolute(python) || path.basename(path.dirname(python)) !== "bin" ||
      !existsSync(python) || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  execFileSync(python, ["-I", "-B", "-c", "import langgraph_sdk, langgraph"], { timeout: 15_000, stdio: "pipe" });
  return python;
}

async function project(files: Record<string, string>, venv: string): Promise<string> {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "project-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  await symlink(venv, path.join(root, ".venv"), "dir");
  return root;
}

async function serve(auth: string) {
  const python = provisionedPython();
  const root = await project({ "graph.py": GRAPH, "auth.py": auth,
    "langgraph.json": JSON.stringify({ graphs: { agent: "./graph.py:agent" }, auth: { path: "./auth.py:auth" } }),
    "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }) },
  path.dirname(path.dirname(python)));
  const { startAgentServer } = await import("../agent-server.js");
  const { mintServeToken } = await import("../token.js");
  const env = { PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false" };
  const handle = await startAgentServer({ projectPath: root, port: 0, token: mintServeToken(), storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
  cleanups.push(() => handle.close());
  const call = async (method: string, route: string, who: string, body?: unknown) => {
    const response = await fetch(`${handle.url}${route}`, { method, headers: {
      authorization: `Bearer ${who}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, text };
  };
  for (let tries = 0; (await call("GET", "/health", "alice")).status !== 200; tries++) {
    expect(tries).toBeLessThan(30);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return call;
}
type Call = Awaited<ReturnType<typeof serve>>;

// alice creates and deletes a project; its route.
async function deletedProject(call: Call): Promise<string> {
  const created = await call("POST", "/studio/v1/projects", "alice", { name: "support" });
  expect(created.status, created.text).toBe(201);
  const at = `/studio/v1/projects/${(JSON.parse(created.text) as { project: { id: string } }).project.id}`;
  const removed = await call("DELETE", at, "alice");
  expect(removed.status, removed.text).toBe(200);
  expect((await call("GET", at, "alice")).status).toBe(404);
  return at;
}

describe.skipIf(!ready)("omega serve restores a deleted project only as a LangGraph policy allows its delete", () => {
  it("a projects write handler that refuses the caller, with no delete handler, refuses the restore (403) and the project stays deleted", async () => {
    const call = await serve(HEAD + onHandler("gate", "projects", "write", DENY_BOB));
    const at = await deletedProject(call);
    const refused = await call("POST", `${at}/restore`, "bob");
    expect(refused.status, refused.text).toBe(403);
    expect((await call("GET", at, "alice")).status).toBe(404);
    const restored = await call("POST", `${at}/restore`, "alice");
    expect(restored.status, restored.text).toBe(200);
    expect(JSON.parse(restored.text)).toMatchObject({ name: "support" });
    expect((await call("GET", at, "alice")).status).toBe(200);
  }, 180_000);

  it("a projects delete handler that allows the caller decides the restore over a write refusal", async () => {
    const call = await serve(HEAD + onHandler("gate", "projects", "write", DENY_BOB) + onHandler("remove", "projects", "delete", ALLOW));
    const at = await deletedProject(call);
    const restored = await call("POST", `${at}/restore`, "bob");
    expect(restored.status, restored.text).toBe(200);
    expect((await call("GET", at, "alice")).status).toBe(200);
  }, 180_000);
});
