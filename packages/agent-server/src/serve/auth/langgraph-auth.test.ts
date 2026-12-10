// langgraph.json `auth.path` (a langgraph_sdk.Auth) for Python LangGraph projects. The filter and loader rows run
// everywhere; the real-Python rows start the installed bridge worker (and, for serve, a real omega serve) and need a
// provisioned Python 3.12.3 venv with the LangGraph fixture pins: OMEGA_CLOUD_PROCESS_TESTS, Linux, and PYTHON or
// $HOME/py312/bin/python. Projects stay under the ignored .omega tree; no model calls.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SERVE_ENTRY_FILTER_REASON, type ServeAuthDecision, type ServeAuthRequest, type ServeResourceContext } from "./actions.js";

interface LangGraphAuthModule {
  applyLangGraphFilter(request: ServeAuthRequest, decision: ServeAuthDecision): ServeAuthDecision;
  langGraphAuthEnvironment(base: NodeJS.ProcessEnv, inline: Readonly<Record<string, string>>, layoutH: boolean): NodeJS.ProcessEnv;
}
// A computed import keeps each row failing on its own before the module exists.
const MODULE = "./langgraph-auth.js";
const load = async (): Promise<LangGraphAuthModule> => await import(/* @vite-ignore */ MODULE) as LangGraphAuthModule;
const { loadProjectAuth } = await import("./project-auth.js");
const { decideServeRequest, SERVE_IMPLICIT_ALLOW } = await import("./actions.js");

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const SCRATCH = path.join(REPO, ".omega", "lgjson-auth");
const ERROR = "Invalid project auth configuration";
const UNAVAILABLE = "Project authorization is unavailable.";
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: lgjson-auth real-Python rows require OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace and a provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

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

const AUTH = `import os
from langgraph_sdk import Auth

auth = Auth()
USERS = {"Bearer alice": {"identity": "alice", "permissions": ["write"], "team": "red"}, "Bearer bob": "bob",
         "Bearer spoof": "channel:slack:T1:U1", "Bearer spoof-service": "service:", "Bearer spoof-service-case": {"identity": " Service:ops "}}

@auth.authenticate
async def authenticate(authorization: str | None, path: str, method: str):
    if authorization == "Bearer env" and os.environ.get("LG_AUTH_INLINE") == "inline-value":
        return {"identity": "env-user", "permissions": []}
    if authorization in USERS:
        return USERS[authorization]
    raise Auth.exceptions.HTTPException(status_code=401, detail="who are you")

@auth.on
async def deny_by_default(ctx, value):
    return False

@auth.on.assistants
async def entries(ctx, value):
    return None

@auth.on.threads.create
async def owned_threads(ctx, value):
    value["metadata"]["owner"] = ctx.user.identity

@auth.on.threads.read
async def read_own(ctx, value):
    return {"owner": ctx.user.identity}

@auth.on.threads.search
async def search_own(ctx, value):
    return {"owner": {"$eq": ctx.user.identity}}

@auth.on.threads.create_run
async def run_own(ctx, value):
    return {"owner": ctx.user.identity}

@auth.on.crons
async def add_owner(ctx, value):
    filters = {"owner": ctx.user.identity}
    value.setdefault("metadata", {}).update(filters)
    return filters

@auth.on.threads.delete
async def writers_delete(ctx, value):
    if "write" not in ctx.permissions:
        raise Auth.exceptions.HTTPException(status_code=403, detail="Only writers delete threads.")
    return {"owner": ctx.user.identity}

@auth.on.threads.update
async def broken(ctx, value):
    raise RuntimeError("synthetic handler failure")

@auth.on.store
async def scope_store(ctx, value):
    value["namespace"] = (ctx.user.identity, *value["namespace"])
`;

// A global add-owner handler: the form LangGraph documents for an owner-scoped deployment.
const GLOBAL_OWNER = `from langgraph_sdk import Auth

auth = Auth()

@auth.authenticate
async def authenticate(authorization: str | None):
    return {"identity": "bob", "permissions": []}

@auth.on
async def owner(ctx, value):
    filters = {"owner": ctx.user.identity}
    value.setdefault("metadata", {}).update(filters)
    return filters
`;

// A threads-only LangGraph policy (the add-owner idiom on @auth.on.threads, no crons or global handler).
const THREADS_ONLY = `import os
from langgraph_sdk import Auth

auth = Auth()

@auth.authenticate
async def authenticate(authorization: str | None):
    if authorization in ("Bearer alice", "Bearer bob"):
        return authorization.split(" ")[1]
    if authorization == "Bearer env" and os.environ.get("LG_AUTH_SERVE_ENV") == "from-options":
        return "env-user"
    raise Auth.exceptions.HTTPException(status_code=401, detail="who are you")

@auth.on.threads
async def owner(ctx, value):
    filters = {"owner": ctx.user.identity}
    value.setdefault("metadata", {}).update(filters)
    return filters
`;

// Complete coverage of LangGraph's resources with no global handler: Omega-only resources have no handler here.
const FULL_NO_GLOBAL = `from langgraph_sdk import Auth

auth = Auth()

@auth.authenticate
async def authenticate(authorization: str | None):
    if authorization in ("Bearer alice", "Bearer bob"):
        return authorization.split(" ")[1]
    raise Auth.exceptions.HTTPException(status_code=401, detail="who are you")

@auth.on.threads
async def threads(ctx, value):
    return None

@auth.on.assistants
async def assistants(ctx, value):
    return None

@auth.on.crons
async def crons(ctx, value):
    return None

@auth.on.store
async def store(ctx, value):
    return False
`;

// LangGraph's first tutorial step: @auth.authenticate only, no @auth.on handler at all.
const AUTHENTICATE_ONLY = `from langgraph_sdk import Auth

auth = Auth()

@auth.authenticate
async def authenticate(authorization: str | None):
    if authorization in ("Bearer alice", "Bearer bob"):
        return authorization.split(" ")[1]
    raise Auth.exceptions.HTTPException(status_code=401, detail="who are you")
`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function project(files: Record<string, string>, venv?: string): Promise<string> {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "project-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  if (venv !== undefined) await symlink(venv, path.join(root, ".venv"), "dir");
  return root;
}
const langgraph = (auth: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ graphs: { agent: "./graph.py:agent" }, auth, ...extra });

const thread = (state: "found" | "missing", metadata: Record<string, unknown> = {}): ServeResourceContext =>
  state === "found" ? { kind: "thread", state, threadId: "t1", metadata } : { kind: "thread", state, threadId: "t1" };
const asked = (operationId: string, resource: ServeAuthRequest["resource"], action: ServeAuthRequest["action"], resourceContext?: ServeResourceContext): ServeAuthRequest =>
  ({ operationId, resource, action, method: "GET", pathname: "/studio/v1/x", principal: { kind: "user", id: "bob" }, ...(resourceContext === undefined ? {} : { resourceContext }) });

describe("lgjson-auth: LangGraph filters on omega serve's seam", () => {
  it("LGAUTH-F01 a filter on a scoped collection operation passes through as its scope", async () => {
    const { applyLangGraphFilter } = await load();
    const decision = { allow: true, filter: { owner: "bob" } } as const;
    expect(applyLangGraphFilter(asked("listThreads", "threads", "search"), decision)).toBe(decision);
    expect(applyLangGraphFilter(asked("listRuns", "runs", "search"), decision)).toBe(decision);
  });
  it("LGAUTH-F02 a filter on an existing thread or linked run matches its persisted metadata, else 404", async () => {
    const { applyLangGraphFilter } = await load();
    const decision = { allow: true, filter: { owner: "bob" } } as const;
    expect(applyLangGraphFilter(asked("deleteThread", "threads", "delete", thread("found", { owner: "bob", other: 1 })), decision)).toEqual({ allow: true });
    expect(applyLangGraphFilter(asked("deleteThread", "threads", "delete", thread("found", { owner: "alice" })), decision)).toEqual({ allow: false, status: 404, reason: "Not found" });
    expect(applyLangGraphFilter(asked("deleteThread", "threads", "delete", thread("found", {})), decision)).toMatchObject({ allow: false, status: 404 });
    // Studio's getThread reads no scope, so a found thread is checked here too.
    expect(applyLangGraphFilter(asked("getThread", "threads", "read", thread("found", { owner: "alice" })), decision)).toMatchObject({ allow: false, status: 404 });
    expect(applyLangGraphFilter(asked("getThread", "threads", "read", thread("found", { owner: "bob" })), decision)).toEqual({ allow: true });
    const linked: ServeResourceContext = { kind: "run", state: "linked", runId: "r1", threadId: "t1", metadata: { owner: "bob" } };
    expect(applyLangGraphFilter(asked("cancelRun", "runs", "cancel", linked), decision)).toEqual({ allow: true });
    const other: ServeResourceContext = { kind: "run", state: "linked", runId: "r1", threadId: "t1", metadata: { owner: "eve" } };
    expect(applyLangGraphFilter(asked("cancelRun", "runs", "cancel", other), decision)).toMatchObject({ allow: false, status: 404 });
    for (const state of ["unbound", "orphan"] as const) {
      const run = (state === "orphan" ? { kind: "run", state, runId: "r1", threadId: "t1" } : { kind: "run", state, runId: "r1" }) as ServeResourceContext;
      expect(applyLangGraphFilter(asked("getRun", "runs", "read", run), decision), state).toMatchObject({ allow: false, status: 404 });
    }
    // A thread run keeps its filter past the match, for the tracing project it names only (the thread match itself is unchanged).
    expect(applyLangGraphFilter(asked("createThreadRun", "threads", "create_run", thread("missing")), decision)).toEqual({ allow: true, filter: { owner: "bob" } });
    expect(applyLangGraphFilter(asked("createThreadRun", "threads", "create_run", thread("found", { owner: "bob" })), decision)).toEqual({ allow: true, filter: { owner: "bob" } });
    expect(applyLangGraphFilter(asked("createThreadRun", "threads", "create_run", thread("found", { owner: "eve" })), decision)).toMatchObject({ allow: false, status: 404 });
    // A copy's filter checks its source; the copy keeps its stamp.
    const copy = { allow: true, metadata: { owner: "bob" }, filter: { owner: "bob" } } as const;
    expect(applyLangGraphFilter(asked("copyThread", "threads", "create", thread("found", { owner: "bob" })), copy)).toEqual({ allow: true, metadata: { owner: "bob" } });
    expect(applyLangGraphFilter(asked("copyThread", "threads", "create", thread("found", { owner: "eve" })), copy)).toMatchObject({ allow: false, status: 404 });
  });
  it("LGAUTH-F03 a filter omega serve cannot apply refuses instead of allowing", async () => {
    const { applyLangGraphFilter } = await load();
    const decision = { allow: true, filter: { owner: "bob" } } as const;
    expect(() => applyLangGraphFilter(asked("createThread", "threads", "create", { kind: "unsupported" }), decision)).toThrow(UNAVAILABLE);
    // A run names a preset, or takes the entry's default, and Studio scopes both to the filter: createRun carries it as its scope.
    // Only a create whose own stamp satisfies the filter can apply it; a filter with no stamp has no thread to match and refuses.
    expect(() => applyLangGraphFilter(asked("createRun", "runs", "create", { kind: "unsupported" }), decision)).toThrow(UNAVAILABLE);
    const stamped = { allow: true, filter: { owner: "bob" }, metadata: { owner: "bob" } } as const;
    expect(applyLangGraphFilter(asked("createRun", "runs", "create", { kind: "unsupported" }), stamped)).toBe(stamped);
    expect(() => applyLangGraphFilter(asked("createRun", "runs", "create", { kind: "unsupported" }), { ...stamped, metadata: { owner: "alice" } })).toThrow(UNAVAILABLE);
    expect(() => applyLangGraphFilter(asked("createPreset", "assistants", "create"), decision)).toThrow(UNAVAILABLE);
    expect(() => applyLangGraphFilter(asked("verifyReceipts", "receipts", "read"), decision)).toThrow(UNAVAILABLE);
    const refusal = { allow: false, status: 403, reason: "no" } as const;
    expect(applyLangGraphFilter(asked("createRun", "runs", "create"), refusal)).toBe(refusal);
    expect(applyLangGraphFilter(asked("createRun", "runs", "create"), { allow: true })).toEqual({ allow: true });
  });
  it("LGAUTH-F07 a filter on an entry read or the entry list matches the entry's fixed empty metadata and hides it, instead of throwing", async () => {
    const { applyLangGraphFilter } = await load();
    const decision = { allow: true, filter: { owner: "bob" } } as const;
    // An entry (an implicit assistant) carries no metadata: no filter entry matches, so the read is the 404 that tells a filtered
    // caller from a refused one (the entry reason), and the list names no entry.
    for (const operationId of ["getEntry", "getEntryGraph", "getEntrySchemas", "getEntrySubgraphs", "getEntrySubgraph", "listEntries"]) {
      expect(applyLangGraphFilter(asked(operationId, "entries", operationId === "listEntries" ? "search" : "read"), decision), operationId)
        .toEqual({ allow: false, status: 404, reason: SERVE_ENTRY_FILTER_REASON, entryFilter: { owner: "bob" } });
    }
    // A filter that is not at most 8 string entries is refused, not matched; an unfiltered allow and a refusal pass unchanged.
    expect(applyLangGraphFilter(asked("getEntry", "entries", "read"), { allow: true, filter: {} })).toMatchObject({ allow: false, status: 403 });
    expect(applyLangGraphFilter(asked("getEntry", "entries", "read"), { allow: true })).toEqual({ allow: true });
    const refusal = { allow: false, status: 403, reason: "no" } as const;
    expect(applyLangGraphFilter(asked("listEntries", "entries", "search"), refusal)).toBe(refusal);
    // Every other entry route (a UI file, handoffs, a model need) stays refused by a filter it cannot place.
    expect(() => applyLangGraphFilter(asked("getEntryHandoffs", "entries", "read"), decision)).toThrow(UNAVAILABLE);
  });
  it("LGAUTH-F05 a cron's by-id routes keep their filter, whether or not the cron's thread exists", async () => {
    const { applyLangGraphFilter } = await load();
    const decision = { allow: true, filter: { owner: "alice" } } as const;
    const contexts: ServeResourceContext[] = [thread("missing"), thread("found", { owner: "bob" })];
    for (const operationId of ["getCron", "updateCron", "runCron", "deleteCron"]) {
      for (const context of contexts) {
        expect(applyLangGraphFilter(asked(operationId, "crons", "read", context), decision), `${operationId} ${context.kind === "thread" ? context.state : ""}`).toBe(decision);
      }
    }
  });
  it("LGAUTH-F06 the threads asks made for a cron's by-id routes match the cron's thread, and keep the filter on a match or a missing thread", async () => {
    const { applyLangGraphFilter } = await load();
    const decision = { allow: true, filter: { owner: "alice" } } as const;
    for (const operationId of ["getCron", "updateCron", "runCron", "deleteCron"]) {
      expect(applyLangGraphFilter(asked(operationId, "threads", "create_run", thread("found", { owner: "bob" })), decision), operationId).toMatchObject({ allow: false, status: 404 });
      expect(applyLangGraphFilter(asked(operationId, "threads", "create_run", thread("found", { owner: "alice" })), decision), operationId).toBe(decision);
      expect(applyLangGraphFilter(asked(operationId, "threads", "create_run", thread("missing")), decision), operationId).toBe(decision);
    }
  });
  it("LGAUTH-F04 the worker environment is the allowlist, then the inline env without the refused names", async () => {
    const { langGraphAuthEnvironment } = await load();
    expect(langGraphAuthEnvironment({ PATH: "/bin", PYTHONPATH: "x", pythonhome: "y", FI_KEY: "k", OMEGA_SERVE_TOKEN: "t", omega_x: "z", KEEP: "1" }, { INLINE: "v", OMEGA_Y: "1" }, false))
      .toEqual({ PATH: "/bin", INLINE: "v" });
  });
});

describe("lgjson-auth: loading a langgraph.json auth.path", () => {
  const files = { "graph.py": GRAPH, "auth.py": AUTH, "pkg/__init__.py": "", "pkg/auth.py": AUTH, "_hidden.py": AUTH };
  it.each([
    ["LGAUTH-L01 an escaping module", "../auth.py:auth"],
    ["LGAUTH-L02 a module without ./", "auth.py:auth"],
    ["LGAUTH-L03 a private export", "./auth.py:_auth"],
    ["LGAUTH-L04 a non-identifier export", "./auth.py:bad-name"],
    ["LGAUTH-L05 a missing module", "./missing.py:auth"],
    ["LGAUTH-L06 a package __init__ at the root", "./__init__.py:auth"],
    ["LGAUTH-L07 a non-identifier module part", "./my-pkg/auth.py:auth"],
    ["LGAUTH-L08 two colons", "./auth.py:auth:extra"],
    ["LGAUTH-L09 a non-Python module", "./auth.ts:auth"]
  ])("%s is refused before anything starts", async (_, selector) => {
    const root = await project({ ...files, "langgraph.json": langgraph({ path: selector }) });
    await expect(loadProjectAuth(root)).rejects.toThrow(ERROR);
  });
  it("LGAUTH-L10 a symbolic-link module is refused", async () => {
    const root = await project({ ...files, "langgraph.json": langgraph({ path: "./linked.py:auth" }) });
    await symlink(path.join(root, "auth.py"), path.join(root, "linked.py"));
    await expect(loadProjectAuth(root)).rejects.toThrow(ERROR);
  });
  it("LGAUTH-L11 auth.openapi and auth.disable_studio_auth stay refused by name", async () => {
    for (const extra of [{ openapi: { securitySchemes: {} } }, { disable_studio_auth: true }]) {
      const root = await project({ ...files, "langgraph.json": langgraph({ path: "./auth.py:auth", ...extra }) });
      await expect(loadProjectAuth(root)).rejects.toThrow(ERROR);
    }
  });
  it("LGAUTH-L12 a manifest auth and a langgraph.json auth together are refused", async () => {
    const root = await project({ ...files, "langgraph.json": langgraph({ path: "./auth.py:auth" }), "omega.studio.json": JSON.stringify({
      entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }], auth: { path: "./auth.py:auth" } }) });
    await expect(loadProjectAuth(root)).rejects.toThrow(ERROR);
  });
  it("LGAUTH-L13 auth on JavaScript graphs is refused", async () => {
    const root = await project({ "agent.mjs": "export const graph = {};", "auth.py": AUTH,
      "langgraph.json": JSON.stringify({ graphs: { agent: "./agent.mjs:graph" }, auth: { path: "./auth.py:auth" } }) });
    await expect(loadProjectAuth(root)).rejects.toThrow(ERROR);
  });
  it("LGAUTH-L15 a manifest that does not name the root langgraph.json ignores its auth", async () => {
    const root = await project({ ...files, "langgraph.json": langgraph({ path: "./missing.py:auth" }), "omega.studio.json": JSON.stringify({ entries: [] }) });
    await expect(loadProjectAuth(root)).resolves.toBeUndefined();
  });
  it("LGAUTH-L14 a langgraph.json without auth leaves serve's own auth alone", async () => {
    const root = await project({ ...files, "langgraph.json": JSON.stringify({ graphs: { agent: "./graph.py:agent" } }) });
    await expect(loadProjectAuth(root)).resolves.toBeUndefined();
  });
});

function provisionedPython(): string {
  const python = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
  if (!path.isAbsolute(python) || path.basename(path.dirname(python)) !== "bin" ||
      !existsSync(python) || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  execFileSync(python, ["-I", "-B", "-c", "import langgraph_sdk, langgraph"], { timeout: 15_000, stdio: "pipe" });
  return python;
}
const venvOf = (python: string) => path.dirname(path.dirname(python));
const user = (id: string, permissions: string[] = [], extra: Record<string, unknown> = {}) =>
  ({ kind: "user", id, attributes: { langgraph: { user: { identity: id, permissions, ...extra } } } }) as const;

describe.skipIf(!ready)("lgjson-auth: the real langgraph_sdk.Auth worker", () => {
  async function started(auth = AUTH, extra: Record<string, unknown> = {}) {
    const root = await project({ "graph.py": GRAPH, "src/auth.py": auth, "langgraph.json": langgraph({ path: "./src/auth.py:auth" }, extra) }, venvOf(provisionedPython()));
    const loaded = await loadProjectAuth(root);
    expect(loaded).toBeDefined();
    cleanups.push(async () => { await loaded!.close?.(); });
    return loaded!;
  }
  it("LGAUTH-P01 authenticate maps LangGraph users to serve identities and refuses the rest", async () => {
    const loaded = await started();
    const ask = (authorization?: string) => loaded.authenticate({ method: "GET", pathname: "/studio/v1/threads",
      headers: authorization === undefined ? {} : { authorization } });
    expect(await ask("Bearer alice")).toEqual(user("alice", ["write"], { team: "red" }));
    expect(await ask("Bearer bob")).toEqual(user("bob"));
    expect(await ask("Bearer carol")).toBeNull();
    // Identities spelled like non-user principals never authenticate, so they never share those principals' filters.
    expect(await ask("Bearer spoof")).toBeNull();
    expect(await ask()).toBeNull();
  });
  it("LGAUTH-P12 an authenticate identity starting with service:, in any case after trimming, is refused (the service identity's spelling)", async () => {
    const loaded = await started();
    const ask = (authorization: string) => loaded.authenticate({ method: "GET", pathname: "/studio/v1/threads", headers: { authorization } });
    // principal_user spells the platform's { kind: "service" } as "service:"; no user may share its filters.
    expect(await ask("Bearer spoof-service")).toBeNull();
    expect(await ask("Bearer spoof-service-case")).toBeNull();
    // Control on the same worker: an ordinary identity still authenticates.
    expect(await ask("Bearer bob")).toEqual(user("bob"));
  });
  it("LGAUTH-P02 the inline langgraph.json env reaches the handlers", async () => {
    const loaded = await started(AUTH, { env: { LG_AUTH_INLINE: "inline-value" } });
    expect(await loaded.authenticate({ method: "GET", pathname: "/", headers: { authorization: "Bearer env" } })).toEqual(user("env-user"));
  });
  it("LGAUTH-P03 authorization follows LangGraph's most specific handler and answers", async () => {
    const loaded = await started();
    const handler = loaded.auth!["*"]!;
    const decide = (operationId: string, resource: ServeAuthRequest["resource"], action: ServeAuthRequest["action"], principal = user("bob"), resourceContext?: ServeResourceContext) =>
      handler({ operationId, resource, action, method: "GET", pathname: "/studio/v1/x", principal, ...(resourceContext === undefined ? {} : { resourceContext }) });
    expect(await decide("createThread", "threads", "create")).toEqual({ allow: true, metadata: { owner: "bob" } });
    expect(await decide("listThreads", "threads", "search")).toEqual({ allow: true, filter: { owner: "bob" } });
    expect(await decide("getThread", "threads", "read")).toEqual({ allow: true, filter: { owner: "bob" } });
    expect(await decide("listEntries", "entries", "search")).toEqual({ allow: true });
    expect(await decide("listReceipts", "receipts", "search")).toEqual({ allow: false, status: 403, reason: "Forbidden" });
    expect(await decide("deleteThread", "threads", "delete", user("bob"), thread("found", { owner: "bob" })))
      .toEqual({ allow: false, status: 403, reason: "Only writers delete threads." });
    expect(await decide("deleteThread", "threads", "delete", user("alice", ["write"]), thread("found", { owner: "alice" }))).toEqual({ allow: true });
    expect(await decide("deleteThread", "threads", "delete", user("alice", ["write"]), thread("found", { owner: "bob" }))).toMatchObject({ allow: false, status: 404 });
    expect(await decide("createThreadRun", "threads", "create_run", user("alice"), thread("found", { owner: "bob" }))).toMatchObject({ allow: false, status: 404 });
  });
  it("LGAUTH-P06 a copy reads its source through threads.read and stamps the copy through threads.create", async () => {
    const loaded = await started();
    const handler = loaded.auth!["*"]!;
    const copy = (principal: ReturnType<typeof user>, owner: string) => handler({ operationId: "copyThread", resource: "threads", action: "create",
      method: "POST", pathname: "/studio/v1/threads/t1/copy", principal, resourceContext: thread("found", { owner }) });
    expect(await copy(user("bob"), "alice")).toMatchObject({ allow: false, status: 404 });
    expect(await copy(user("alice"), "alice")).toEqual({ allow: true, metadata: { owner: "alice" } });
  });
  it("LGAUTH-P07 LangGraph's add-owner idiom applies as a filter; a store allow cannot be checked, a store refusal applies", async () => {
    const loaded = await started();
    const handler = loaded.auth!["*"]!;
    expect(await handler({ operationId: "listCrons", resource: "runs", action: "search", method: "GET", pathname: "/studio/v1/crons", principal: user("bob") }))
      .toEqual({ allow: true, filter: { owner: "bob" } });
    await expect(handler({ operationId: "getStoreItem", resource: "store", action: "read", method: "GET", pathname: "/store/items", principal: user("bob") })).rejects.toThrow(UNAVAILABLE);
    const denying = await started(AUTH.replace(/@auth\.on\.store\n[\s\S]*$/u, "@auth.on.store\nasync def no_store(ctx, value):\n    return False\n"));
    expect(await denying.auth!["*"]!({ operationId: "getStoreItem", resource: "store", action: "read", method: "GET", pathname: "/store/items", principal: user("bob") }))
      .toEqual({ allow: false, status: 403, reason: "Forbidden" });
  });
  it("LGAUTH-P04 a raising handler, an unusable filter and an unapplied value change refuse", async () => {
    const loaded = await started();
    const handler = loaded.auth!["*"]!;
    const decide = (operationId: string, resource: ServeAuthRequest["resource"], action: ServeAuthRequest["action"]) =>
      handler({ operationId, resource, action, method: "GET", pathname: "/studio/v1/x", principal: user("bob") });
    await expect(decide("updateThread", "threads", "update")).rejects.toThrow(UNAVAILABLE);
    await expect(decide("getStoreItem", "store", "read")).rejects.toThrow(UNAVAILABLE);
  });
  it("LGAUTH-P13 a global add-owner handler stamps and scopes a stateless run, and stamps an assistant create", async () => {
    const loaded = await started(GLOBAL_OWNER);
    const decide = (operationId: string, resource: ServeAuthRequest["resource"], action: ServeAuthRequest["action"]) =>
      loaded.auth!["*"]!({ operationId, resource, action, method: "POST", pathname: "/studio/v1/x", principal: user("bob") });
    // A stateless run keeps its filter (it scopes the preset and project the run names) and stamps its kept pause with the owner.
    await expect(decide("createRun", "runs", "create")).resolves.toEqual({ allow: true, metadata: { owner: "bob" }, filter: { owner: "bob" } });
    await expect(decide("createRunStream", "runs", "create")).resolves.toEqual({ allow: true, metadata: { owner: "bob" }, filter: { owner: "bob" } });
    // An assistant create stamps its preset; the stamp satisfies the filter, so none stays.
    await expect(decide("createPreset", "assistants", "create")).resolves.toEqual({ allow: true, metadata: { owner: "bob" } });
    // A thread create is unchanged.
    await expect(decide("createThread", "threads", "create")).resolves.toEqual({ allow: true, metadata: { owner: "bob" } });
    // The run on a thread is not a create: it keeps only its filter.
    await expect(loaded.auth!["*"]!({ operationId: "createThreadRun", resource: "runs", action: "create", method: "POST", pathname: "/studio/v1/threads/t1/runs",
      principal: user("bob"), resourceContext: thread("found", { owner: "bob" }) })).resolves.toEqual({ allow: true, filter: { owner: "bob" } });
  });
  it("LGAUTH-P08 a threads-only policy gates thread crons: a cron's thread asks keep their threads action", async () => {
    const loaded = await started(THREADS_ONLY);
    const handler = loaded.auth!["*"]!;
    const decide = (operationId: string, resource: ServeAuthRequest["resource"], action: ServeAuthRequest["action"], principal: ReturnType<typeof user>, resourceContext?: ServeResourceContext) =>
      handler({ operationId, resource, action, method: "POST", pathname: "/studio/v1/threads/t1/crons", principal, ...(resourceContext === undefined ? {} : { resourceContext }) });
    // createThreadCron asks threads:create_run on the target thread as well as crons:create.
    expect(await decide("createThreadCron", "threads", "create_run", user("bob"), thread("found", { owner: "alice" }))).toMatchObject({ allow: false, status: 404 });
    // A matched filter stays on a thread cron's create: the schedule records it as its creator's scope (serveRetainsFilter in actions.ts).
    // bob's refusal above is the same one over HTTP: "bob cannot schedule on alice's thread, and nothing is created".
    expect(await decide("createThreadCron", "threads", "create_run", user("alice"), thread("found", { owner: "alice" }))).toEqual({ allow: true, filter: { owner: "alice" } });
    // updateCron and runCron re-ask the start of the cron's run as threads:create_run on its thread.
    expect(await decide("updateCron", "threads", "create_run", user("bob"), thread("found", { owner: "alice" }))).toMatchObject({ allow: false, status: 404 });
    expect(await decide("runCron", "threads", "create_run", user("bob"), thread("found", { owner: "alice" }))).toMatchObject({ allow: false, status: 404 });
    // The cron operation's own request is asked as crons, and as threads too: with no crons handler the threads filter is what comes back,
    // and the cron mount hides a cron whose thread does not carry it ("bob's PATCH of alice's schedule answers as a missing cron does").
    expect(await decide("updateCron", "runs", "update", user("bob"), thread("found", { owner: "alice" }))).toEqual({ allow: true, filter: { owner: "bob" } });
    expect(await decide("getCron", "runs", "read", user("bob"), thread("found", { owner: "alice" }))).toEqual({ allow: true, filter: { owner: "bob" } });
    expect(await decide("deleteCron", "runs", "delete", user("bob"), thread("found", { owner: "alice" }))).toEqual({ allow: true, filter: { owner: "bob" } });
    expect(await decide("listCrons", "runs", "search", user("bob"))).toEqual({ allow: true, filter: { owner: "bob" } });
    // A dispatch credential's schedules are scoped by their creator and tenant: no thread owner is asked.
    expect(await decideServeRequest(loaded.auth ?? {}, { operationId: "listCrons", resource: "runs", action: "search", method: "POST", pathname: "/studio/v1/crons",
      principal: { kind: "dispatch", id: "dispatch:tenant:subject" } } as ServeAuthRequest)).toBe(SERVE_IMPLICIT_ALLOW);
    // A newThread cron's delegated threads:create reaches the threads handler; its filter has no thread to apply to (fail-closed).
    await expect(decide("createCron", "threads", "create", user("bob"))).rejects.toThrow(UNAVAILABLE);
  });
  it("LGAUTH-P09 with no handler for them, Omega-only resources are refused; server reads stay open", async () => {
    const loaded = await started(FULL_NO_GLOBAL);
    const handler = loaded.auth!["*"]!;
    const decide = (operationId: string, resource: ServeAuthRequest["resource"], action: ServeAuthRequest["action"]) =>
      handler({ operationId, resource, action, method: "POST", pathname: "/studio/v1/x", principal: user("bob") });
    for (const [operationId, resource, action] of [["stopDeployment", "deployment", "update"], ["resumeDeployment", "deployment", "update"],
      ["getDeploymentStop", "deployment", "read"], ["listReceipts", "receipts", "search"], ["verifyReceipts", "receipts", "read"],
      ["deleteDataset", "datasets", "delete"], ["listDatasets", "datasets", "search"], ["startExperiment", "experiments", "create"],
      ["deleteEvaluator", "evaluators", "delete"], ["getMetrics", "metrics", "read"], ["streamDev", "dev", "stream"]] as const) {
      expect(await decide(operationId, resource, action), operationId).toMatchObject({ allow: false, status: 403 });
    }
    expect(await decide("getInfo", "server", "read")).toEqual({ allow: true });
    expect(await decide("getPrices", "server", "read")).toEqual({ allow: true });
    expect(await decide("listThreads", "threads", "search")).toEqual({ allow: true });
    // A global handler (or a ("*", action) one) still decides them.
    const open = await started(`${FULL_NO_GLOBAL}\n@auth.on\nasync def everything(ctx, value):\n    return None\n`);
    expect(await open.auth!["*"]!({ operationId: "stopDeployment", resource: "deployment", action: "update", method: "POST", pathname: "/studio/v1/deployment/stop", principal: user("bob") }))
      .toEqual({ allow: true });
  });
  it("LGAUTH-P10 an authenticate-only policy is still asked: Omega-only resources are refused, LangGraph ones go on", async () => {
    const loaded = await started(AUTHENTICATE_ONLY);
    const handler = loaded.auth?.["*"];
    expect(handler).toBeDefined();
    const decide = (operationId: string, resource: ServeAuthRequest["resource"], action: ServeAuthRequest["action"]) =>
      handler!({ operationId, resource, action, method: "POST", pathname: "/studio/v1/x", principal: user("bob") });
    for (const [operationId, resource, action] of [["stopDeployment", "deployment", "update"], ["listReceipts", "receipts", "search"],
      ["deleteDataset", "datasets", "delete"], ["streamDev", "dev", "stream"]] as const) {
      expect(await decide(operationId, resource, action), operationId).toMatchObject({ allow: false, status: 403 });
    }
    expect(await decide("getInfo", "server", "read")).toEqual({ allow: true });
    expect(await decide("listThreads", "threads", "search")).toEqual({ allow: true });
    expect(await decide("createCron", "runs", "create")).toEqual({ allow: true });
  });
  it("LGAUTH-P11 an allow no handler gave is serve's implicit allow, never an explicit grant to delegate a cron", async () => {
    // A dispatch credential may store or fire a cron only on an explicit creator decision (crons.ts decideCreator).
    for (const policy of [AUTHENTICATE_ONLY, THREADS_ONLY]) {
      const loaded = await started(policy);
      // A list of crons is asked as threads too (their threads' owner policy), so only the create stays implicit under a threads policy.
      for (const [operationId, resource, action] of [["createCron", "runs", "create"], ...(policy === AUTHENTICATE_ONLY ? [["listCrons", "runs", "search"] as const] : [])] as const) {
        const request = { operationId, resource, action, method: "POST", pathname: "/studio/v1/crons", principal: user("bob") } as ServeAuthRequest;
        expect(await decideServeRequest(loaded.auth ?? {}, request), operationId).toBe(SERVE_IMPLICIT_ALLOW);
      }
    }
  });
  it("LGAUTH-P05 an export that is not an Auth with authenticate stops startup", async () => {
    for (const source of ["auth = object()\n", "from langgraph_sdk import Auth\nauth = Auth()\n",
      "from langgraph_sdk import Auth\nauth = Auth()\n@auth.authenticate\nasync def who(request):\n    return 'x'\n"]) {
      const root = await project({ "graph.py": GRAPH, "auth.py": source, "langgraph.json": langgraph({ path: "./auth.py:auth" }) }, venvOf(provisionedPython()));
      await expect(loadProjectAuth(root)).rejects.toThrow(ERROR);
    }
  });
});

describe.skipIf(!ready)("lgjson-auth: omega serve with a langgraph.json auth.path", () => {
  it("LGAUTH-S01 serve authenticates, stamps, filters and refuses through the LangGraph handlers", async () => {
    const python = provisionedPython();
    const root = await project({ "graph.py": GRAPH, "auth.py": AUTH, "langgraph.json": langgraph({ path: "./auth.py:auth" }),
      "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }) }, venvOf(python));
    const { startAgentServer } = await import("../agent-server.js");
    const { mintServeToken } = await import("../token.js");
    const env = { PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false" };
    const handle = await startAgentServer({ projectPath: root, port: 0, token: mintServeToken(), storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    cleanups.push(() => handle.close());
    const call = async (method: string, route: string, who?: string, body?: unknown) => {
      const response = await fetch(`${handle.url}${route}`, { method, headers: {
        ...(who === undefined ? {} : { authorization: `Bearer ${who}` }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      return { status: response.status, body: text === "" ? undefined : JSON.parse(text) as Record<string, any> };
    };
    expect((await call("GET", "/studio/v1/threads")).status).toBe(401);
    expect((await call("GET", "/studio/v1/threads", "carol")).status).toBe(401);
    // /health stays open (no identity asked); it answers 200 once the bridge entry is ready.
    for (let tries = 0; (await call("GET", "/health")).status !== 200; tries++) {
      expect(tries, JSON.stringify([(await call("GET", "/health")).body, handle.project.entries])).toBeLessThan(30);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const created = await call("POST", "/studio/v1/threads", "alice", { entryId: "agent" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body!.id as string;
    expect(created.body!.metadata).toMatchObject({ owner: "alice" });
    expect((await call("GET", `/studio/v1/threads/${id}`, "alice")).status).toBe(200);
    expect((await call("GET", `/studio/v1/threads/${id}`, "bob")).status).toBe(404);
    const listed = (who: string) => call("GET", "/studio/v1/threads", who).then(answer => JSON.stringify(answer.body));
    expect(await listed("alice")).toContain(id);
    expect(await listed("bob")).not.toContain(id);
    expect(await call("DELETE", `/studio/v1/threads/${id}`, "bob")).toMatchObject({ status: 403, body: { error: { message: "Only writers delete threads." } } });
    expect((await call("POST", `/studio/v1/threads/${id}/runs`, "bob", { entryId: "agent", input: {} })).status).toBe(404);
    expect((await call("POST", `/studio/v1/threads/${id}/copy`, "bob", {})).status).toBe(404);
    expect((await call("PATCH", `/studio/v1/threads/${id}`, "alice", { metadata: { note: "x" } })).status).toBe(500);
    expect((await call("GET", "/studio/v1/receipts", "alice")).status).toBe(403);
    expect((await call("DELETE", `/studio/v1/threads/${id}`, "alice")).status).toBeLessThan(300);
  }, 60_000);
});

describe.skipIf(!ready)("lgjson-auth: omega serve refuses what a LangGraph policy does not cover", () => {
  async function serve(auth: string, extraEnv: Record<string, string> = {}, extraConfig: Record<string, unknown> = {}) {
    const python = provisionedPython();
    const root = await project({ "graph.py": GRAPH, "auth.py": auth, "langgraph.json": langgraph({ path: "./auth.py:auth" }, extraConfig),
      "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }) }, venvOf(python));
    const { startAgentServer } = await import("../agent-server.js");
    const { mintServeToken } = await import("../token.js");
    const env = { PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false", ...extraEnv };
    const handle = await startAgentServer({ projectPath: root, port: 0, token: mintServeToken(), storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    cleanups.push(() => handle.close());
    const call = async (method: string, route: string, who?: string, body?: unknown) => {
      const response = await fetch(`${handle.url}${route}`, { method, headers: {
        ...(who === undefined ? {} : { authorization: `Bearer ${who}` }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      return { status: response.status, body: text === "" ? undefined : JSON.parse(text) as Record<string, any> };
    };
    for (let tries = 0; (await call("GET", "/health")).status !== 200; tries++) {
      expect(tries).toBeLessThan(30);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return call;
  }
  it("LGAUTH-S02 under a threads-only owner policy, bob cannot schedule or re-point a cron on alice's thread", async () => {
    const call = await serve(THREADS_ONLY);
    const created = await call("POST", "/studio/v1/threads", "alice", { entryId: "agent" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body!.id as string;
    const cron = { schedule: "@daily", entry: "agent", input: { total: 1 } };
    // The run path is closed to bob; the cron path must be too.
    expect((await call("POST", `/studio/v1/threads/${id}/runs`, "bob", { entryId: "agent", input: {} })).status).toBe(404);
    const refused = await call("POST", `/studio/v1/threads/${id}/crons`, "bob", cron);
    expect(refused.status, JSON.stringify(refused.body)).toBe(404);
    const own = await call("POST", `/studio/v1/threads/${id}/crons`, "alice", cron);
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const patched = await call("PATCH", `/studio/v1/crons/${encodeURIComponent(own.body!.id as string)}`, "bob", { input: { total: 2 } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(404);
  }, 60_000);
  describe("a threads-only owner policy and a cron on alice's thread", () => {
    /** alice's thread with her cron on it; bob is a second user the policy keeps out of that thread. */
    async function scene() {
      const call = await serve(THREADS_ONLY);
      const created = await call("POST", "/studio/v1/threads", "alice", { entryId: "agent" });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const threadId = created.body!.id as string;
      const made = await call("POST", `/studio/v1/threads/${threadId}/crons`, "alice", { schedule: "@daily", entry: "agent", input: { total: 1 } });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const cronId = made.body!.id as string;
      const cronPath = `/studio/v1/crons/${encodeURIComponent(cronId)}`;
      /** What alice sees of her cron and her thread's runs: a refused call leaves every part of it as it was. */
      const alice = async () => {
        const got = await call("GET", cronPath, "alice");
        const listed = await call("POST", "/studio/v1/crons/search", "alice", { select: ["metadata", "updatedAt"] });
        const runs = await call("GET", `/studio/v1/threads/${threadId}/runs`, "alice");
        return JSON.stringify([got.status, got.body, listed.status, listed.body, runs.status, runs.body]);
      };
      /** The same call on a cron that does not exist: a hidden cron answers exactly so, with the id taken out. */
      const same = async (send: (id: string) => Promise<{ status: number; body: Record<string, any> | undefined }>) => {
        const answer = await send(cronId);
        expect(answer.status, JSON.stringify(answer.body)).toBe(404);
        const wanted = await send("cron_does_not_exist");
        expect(wanted.status).toBe(404);
        expect(JSON.stringify(answer.body).split(cronId).join("<id>")).toBe(JSON.stringify(wanted.body).split("cron_does_not_exist").join("<id>"));
        expect(JSON.stringify(answer.body)).not.toContain(threadId);
      };
      return { call, threadId, cronId, cronPath, alice, same };
    }
    it("bob's search, count and list leave alice's cron out and answer 200 without her thread id", async () => {
      const { call, threadId, cronId } = await scene();
      for (const [method, route, body] of [["POST", "/studio/v1/crons/search", {}], ["POST", "/studio/v1/crons/count", {}], ["GET", "/studio/v1/crons", undefined]] as const) {
        const answer = await call(method, route, "bob", body);
        expect(answer.status, `${route} ${JSON.stringify(answer.body)}`).toBe(200);
        expect(JSON.stringify(answer.body), route).not.toContain(cronId);
        expect(JSON.stringify(answer.body), route).not.toContain(threadId);
      }
      expect((await call("POST", "/studio/v1/crons/count", "bob", {})).body).toMatchObject({ count: 0 });
      expect(JSON.stringify((await call("POST", "/studio/v1/crons/search", "alice", {})).body)).toContain(cronId);
      expect((await call("POST", "/studio/v1/crons/count", "alice", {})).body).toMatchObject({ count: 1 });
    }, 60_000);
    it("bob's GET of alice's cron answers as a missing cron does", async () => {
      const { call, same } = await scene();
      await same(id => call("GET", `/studio/v1/crons/${id}`, "bob"));
    }, 60_000);
    it.each([["input", { input: { total: 2 } }], ["schedule", { schedule: "@hourly" }], ["pause state", { paused: true }]])("bob's PATCH of alice's %s answers as a missing cron does and changes nothing", async (_name, patch) => {
      const { call, alice, same } = await scene();
      const before = await alice();
      await same(id => call("PATCH", `/studio/v1/crons/${id}`, "bob", patch));
      expect(await alice()).toBe(before);
    }, 60_000);
    it("bob's run of alice's cron answers as a missing cron does and starts no run", async () => {
      const { call, alice, same } = await scene();
      const before = await alice();
      await same(id => call("POST", `/studio/v1/crons/${id}/run`, "bob", {}));
      expect(await alice()).toBe(before);
    }, 60_000);
    it("bob's DELETE of alice's cron answers as a missing cron does and deletes nothing", async () => {
      const { call, alice, same } = await scene();
      const before = await alice();
      await same(id => call("DELETE", `/studio/v1/crons/${id}`, "bob"));
      expect(await alice()).toBe(before);
    }, 60_000);
    it("bob cannot schedule on alice's thread, and nothing is created", async () => {
      const { call, threadId, alice } = await scene();
      const before = await alice();
      const refused = await call("POST", `/studio/v1/threads/${threadId}/crons`, "bob", { schedule: "@daily", entry: "agent", input: {} });
      expect(refused.status, JSON.stringify(refused.body)).toBe(404);
      expect(JSON.stringify(refused.body)).not.toContain("thread_");
      expect(await alice()).toBe(before);
    }, 60_000);
    it("bob's search, update, run and delete through the LangGraph routes answer as above and change nothing", async () => {
      const { call, threadId, cronId, alice, same } = await scene();
      const before = await alice();
      for (const route of ["/runs/crons/search", "/runs/crons/count"]) {
        const answer = await call("POST", route, "bob", {});
        expect(answer.status, `${route} ${JSON.stringify(answer.body)}`).toBe(200);
        expect(JSON.stringify(answer.body), route).not.toContain(cronId);
        expect(JSON.stringify(answer.body), route).not.toContain(threadId);
      }
      await same(id => call("PATCH", `/runs/crons/${id}`, "bob", { input: { total: 2 } }));
      await same(id => call("PATCH", `/runs/crons/${id}`, "bob", { schedule: "@weekly" }));
      await same(id => call("DELETE", `/runs/crons/${id}`, "bob"));
      const scheduled = await call("POST", `/threads/${threadId}/runs/crons`, "bob", { assistant_id: "agent", schedule: "@daily" });
      expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(404);
      expect(await alice()).toBe(before);
    }, 60_000);
    it("alice's own search, read, update and delete go on, through both routes", async () => {
      const { call, threadId, cronId, cronPath } = await scene();
      expect((await call("GET", cronPath, "alice")).status).toBe(200);
      expect(JSON.stringify((await call("POST", "/studio/v1/crons/search", "alice", {})).body)).toContain(cronId);
      expect(JSON.stringify((await call("POST", "/runs/crons/search", "alice", {})).body)).toContain(cronId);
      expect((await call("PATCH", cronPath, "alice", { schedule: "@hourly" })).status).toBe(200);
      expect((await call("PATCH", `/runs/crons/${encodeURIComponent(cronId)}`, "alice", { schedule: "@weekly" })).status).toBe(200);
      expect((await call("POST", `/threads/${threadId}/runs/crons`, "alice", { assistant_id: "agent", schedule: "@daily" })).status).toBe(200);
      expect((await call("DELETE", cronPath, "alice")).status).toBe(200);
      expect((await call("GET", cronPath, "alice")).status).toBe(404);
    }, 120_000);
  });
  it("LGAUTH-S03 under a full-coverage policy with no global handler, Omega-only routes refuse an end user", async () => {
    const call = await serve(FULL_NO_GLOBAL);
    expect((await call("GET", "/studio/v1/info", "bob")).status).toBe(200);
    const stop = await call("POST", "/deployment/stop", "bob", {});
    expect(stop.status, JSON.stringify(stop.body)).toBe(403);
    expect((await call("GET", "/studio/v1/receipts", "bob")).status).toBe(403);
    expect((await call("DELETE", "/studio/v1/datasets/ds-missing", "bob")).status).toBe(403);
    // The deployment is still running for everyone.
    expect((await call("GET", "/studio/v1/info", "alice")).status).toBe(200);
  }, 60_000);
  it("LGAUTH-S05 under an authenticate-only policy, Omega-only routes refuse an end user; LangGraph routes go on", async () => {
    const call = await serve(AUTHENTICATE_ONLY);
    expect((await call("GET", "/studio/v1/threads", "bob")).status).toBe(200);
    expect((await call("GET", "/studio/v1/info", "bob")).status).toBe(200);
    const stop = await call("POST", "/deployment/stop", "bob", {});
    expect(stop.status, JSON.stringify(stop.body)).toBe(403);
    expect((await call("GET", "/studio/v1/receipts", "bob")).status).toBe(403);
    expect((await call("DELETE", "/studio/v1/datasets/ds-missing", "bob")).status).toBe(403);
    const created = await call("POST", "/studio/v1/threads", "alice", { entryId: "agent" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await call("GET", "/studio/v1/info", "alice")).status).toBe(200);
  }, 60_000);
  it("LGAUTH-S04 a declared name takes the server's value only when the operator allowlists it, and the parent process's value is not used", async () => {
    expect(process.env.LG_AUTH_SERVE_ENV).toBeUndefined();
    const declared = { env: { LG_AUTH_SERVE_ENV: "project-value" } };
    const allowed = await serve(THREADS_ONLY, { LG_AUTH_SERVE_ENV: "from-options", OMEGA_BRIDGE_ENV_PASSTHROUGH: "LG_AUTH_SERVE_ENV" }, declared);
    expect((await allowed("GET", "/studio/v1/threads", "env")).status).toBe(200);
    const notAllowed = await serve(THREADS_ONLY, { LG_AUTH_SERVE_ENV: "from-options", OMEGA_BRIDGE_ENV_PASSTHROUGH: "" }, declared);
    expect((await notAllowed("GET", "/studio/v1/threads", "env")).status).toBe(401);
    process.env.LG_AUTH_SERVE_ENV = "from-options";
    try {
      const parent = await serve(THREADS_ONLY, { OMEGA_BRIDGE_ENV_PASSTHROUGH: "LG_AUTH_SERVE_ENV" }, declared);
      expect((await parent("GET", "/studio/v1/threads", "env")).status).toBe(401);
    } finally { delete process.env.LG_AUTH_SERVE_ENV; }
  }, 90_000);
});

// A LangGraph policy for an Omega-only resource (projects or annotationQueues): a global allow, and the handlers `extra` adds.
const DELETE_ORDER_HEAD = `from langgraph_sdk import Auth

auth = Auth()

@auth.authenticate
async def authenticate(authorization: str | None):
    if authorization in ("Bearer alice", "Bearer bob", "Bearer carol"):
        return authorization.split(" ")[1]
    raise Auth.exceptions.HTTPException(status_code=401, detail="who are you")

@auth.on
async def everyone(ctx, value):
    return None
`;
const onHandler = (name: string, resource: string, action: string | undefined, body: string) =>
  `\n@auth.on(resources=${JSON.stringify(resource)}${action === undefined ? "" : `, actions=${JSON.stringify(action)}`})\nasync def ${name}(ctx, value):\n${body}\n`;
// bob is refused, carol is allowed with an owner filter, alice is allowed unfiltered.
const WRITE_GATE = `    if ctx.user.identity == "bob":
        return False
    if ctx.user.identity == "carol":
        return {"owner": "carol"}
    return None`;
const ALLOW = "    return None";
const DENY_BOB = `    if ctx.user.identity == "bob":
        return False
    return None`;

describe.skipIf(!ready)("lgjson-auth: a project or annotation queue delete under a LangGraph policy is decided as LangGraph decides a write when no delete handler exists", () => {
  async function serve(auth: string) {
    const python = provisionedPython();
    const root = await project({ "graph.py": GRAPH, "auth.py": auth, "langgraph.json": langgraph({ path: "./auth.py:auth" }),
      "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }) }, venvOf(python));
    const { startAgentServer } = await import("../agent-server.js");
    const { mintServeToken } = await import("../token.js");
    const env = { PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false" };
    const handle = await startAgentServer({ projectPath: root, port: 0, token: mintServeToken(), storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
    cleanups.push(() => handle.close());
    // `forwarded` sends a forwarding header, as a request through a proxy carries: the loopback price allowance is not given to it.
    const call = async (method: string, route: string, who: string, body?: unknown, forwarded = false) => {
      const response = await fetch(`${handle.url}${route}`, { method, headers: {
        authorization: `Bearer ${who}`, ...(forwarded ? { "x-forwarded-for": "203.0.113.7" } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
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
  const KINDS = [
    { resource: "projects", route: "/studio/v1/projects", body: { name: "support" }, id: (text: string) => (JSON.parse(text) as { project: { id: string } }).project.id },
    { resource: "annotationQueues", route: "/studio/v1/annotation-queues", body: { name: "Review" }, id: (text: string) => (JSON.parse(text) as { queue: { id: string } }).queue.id }
  ] as const;
  async function make(call: Call, kind: typeof KINDS[number]) {
    const created = await call("POST", kind.route, "alice", kind.body);
    expect(created.status, created.text).toBe(201);
    return `${kind.route}/${kind.id(created.text)}`;
  }
  const exists = async (call: Call, at: string) => (await call("GET", at, "alice")).status === 200;

  it.each(KINDS)("LGAUTH-D01 $resource: a write handler that refuses the caller refuses the delete over a global allow (403)", async kind => {
    const call = await serve(DELETE_ORDER_HEAD + onHandler("gate", kind.resource, "write", WRITE_GATE));
    const at = await make(call, kind);
    const refused = await call("DELETE", at, "bob");
    expect(refused.status, refused.text).toBe(403);
    expect(await exists(call, at)).toBe(true);
    const own = await call("DELETE", at, "alice");
    expect(own.status, own.text).toBeLessThan(300);
    expect(await exists(call, at)).toBe(false);
  }, 60_000);
  it.each(KINDS)("LGAUTH-D02 $resource: a write handler's filter scopes the delete: another scope's row answers 404 and stays", async kind => {
    const call = await serve(DELETE_ORDER_HEAD + onHandler("gate", kind.resource, "write", WRITE_GATE));
    const at = await make(call, kind);
    const hidden = await call("DELETE", at, "carol");
    expect(hidden.status, hidden.text).toBe(404);
    expect(await exists(call, at)).toBe(true);
  }, 60_000);
  it.each(KINDS)("LGAUTH-D03 $resource: an explicit delete handler decides the delete on its own, whatever the write handler says", async kind => {
    const allowsDelete = await serve(DELETE_ORDER_HEAD + onHandler("gate", kind.resource, "write", WRITE_GATE) + onHandler("remove", kind.resource, "delete", ALLOW));
    const first = await make(allowsDelete, kind);
    const deleted = await allowsDelete("DELETE", first, "bob");
    expect(deleted.status, deleted.text).toBeLessThan(300);
    expect(await exists(allowsDelete, first)).toBe(false);
    const refusesDelete = await serve(DELETE_ORDER_HEAD + onHandler("gate", kind.resource, "write", ALLOW) + onHandler("remove", kind.resource, "delete", DENY_BOB));
    const second = await make(refusesDelete, kind);
    const refused = await refusesDelete("DELETE", second, "bob");
    expect(refused.status, refused.text).toBe(403);
    expect(await exists(refusesDelete, second)).toBe(true);
  }, 90_000);
  it.each(KINDS)("LGAUTH-D04 $resource: with no delete or write handler, the resource's own handler decides over the global one", async kind => {
    const call = await serve(DELETE_ORDER_HEAD + onHandler("own", kind.resource, undefined, DENY_BOB));
    const at = await make(call, kind);
    const refused = await call("DELETE", at, "bob");
    expect(refused.status, refused.text).toBe(403);
    expect(await exists(call, at)).toBe(true);
  }, 60_000);
  it.each(KINDS)("LGAUTH-D06 $resource: an any-resource delete handler that allows does not lift an any-resource write refusal (403)", async kind => {
    const call = await serve(DELETE_ORDER_HEAD + onHandler("writes", "*", "write", DENY_BOB) + onHandler("deletes", "*", "delete", ALLOW));
    const at = await make(call, kind);
    const refused = await call("DELETE", at, "bob");
    expect(refused.status, refused.text).toBe(403);
    expect(await exists(call, at)).toBe(true);
    const own = await call("DELETE", at, "alice");
    expect(own.status, own.text).toBeLessThan(300);
    expect(await exists(call, at)).toBe(false);
  }, 60_000);
  it("LGAUTH-D05 a price write is not covered by a global or any-resource LangGraph handler: a proxied caller is refused (403) and nothing is set", async () => {
    const call = await serve(DELETE_ORDER_HEAD + onHandler("writes", "*", "write", ALLOW));
    const rates = { inputPerMillionUsd: 1, outputPerMillionUsd: 2 };
    const set = await call("PUT", "/studio/v1/prices/lg-auth-test-model", "alice", rates, true);
    expect(set.status, set.text).toBe(403);
    expect(set.text).toContain("prices:write");
    const removed = await call("DELETE", "/studio/v1/prices/lg-auth-test-model", "alice", undefined, true);
    expect(removed.status, removed.text).toBe(403);
    const table = await call("GET", "/studio/v1/prices", "alice", undefined, true);
    expect(table.status, table.text).toBe(200);
    expect(table.text).not.toContain("lg-auth-test-model");
    // Control: the same write straight from this machine takes the loopback allowance, which no handler gives.
    expect((await call("PUT", "/studio/v1/prices/lg-auth-test-model", "alice", rates)).status).toBe(200);
  }, 60_000);
});
