// A langgraph.json `auth.path` whose handler filters every resource by owner (the add-owner idiom on a global `@auth.on`, the plain
// filter, and the same body scoped to threads), answered over the LangGraph wire. Each row quotes what `langgraph dev`
// (langgraph-api 0.18.4) answered for the same auth.py; the real-Python rows need OMEGA_CLOUD_PROCESS_TESTS and a provisioned venv.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SERVE_ENTRY_FILTER_REASON, type ServeAuthHandlers, type ServeAuthenticate } from "./auth/actions.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const SCRATCH = path.join(REPO, ".omega", "wire-auth-owner-filter");
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: wire-auth-owner-filter rows require OMEGA_CLOUD_PROCESS_TESTS, Linux, a built workspace and a provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

def first(state: State):
    return {"steps": ["first"]}

def ask(state: State):
    return {"steps": ["ask:" + str(interrupt({"question": "Approve?"}))]}

plain_builder = StateGraph(State)
plain_builder.add_node("first", first)
plain_builder.add_edge(START, "first")
plain_builder.add_edge("first", END)
plain = plain_builder.compile()

agent_builder = StateGraph(State)
agent_builder.add_node("first", first)
agent_builder.add_node("ask", ask)
agent_builder.add_edge(START, "first")
agent_builder.add_edge("first", "ask")
agent_builder.add_edge("ask", END)
agent = agent_builder.compile()
`;

const HEAD = `from langgraph_sdk import Auth

auth = Auth()

@auth.authenticate
async def authenticate(authorization: str | None):
    users = {"Bearer alice-token": "alice", "Bearer bob-token": "bob", "Bearer carol-token": "carol"}
    if authorization in users:
        return {"identity": users[authorization], "permissions": []}
    raise Auth.exceptions.HTTPException(status_code=401, detail="no")
`;
const ADD_OWNER = `    filters = {"owner": ctx.user.identity}
    value.setdefault("metadata", {}).update(filters)
    return filters
`;
// D: a non-owner filter ({tier: "admin"}) on assistants:read; threads and runs are allowed for everyone and stamped with the caller's
// tier (carol is the admin). E: the same, and assistants:read is refused outright for bob.
const TIERED = (assistantsRead: string, before = "") => `${HEAD}
@auth.on
async def policy(ctx: Auth.types.AuthContext, value: dict):
${before}    tier = "admin" if ctx.user.identity == "carol" else "user"
    if ctx.resource == "assistants" and ctx.action in ("read", "search"):
${assistantsRead}
    if ctx.resource in ("threads", "runs") and ctx.action == "create":
        value.setdefault("metadata", {})["tier"] = tier
    return None
`;
// The logging variants: the global handler first appends "<resource> <action> <marker-or-none> <identity>" to ask.log beside auth.py.
const ASK_LOG = `    import os
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "ask.log"), "a") as log:
        log.write(ctx.resource + " " + ctx.action + " " + ("marker" if value.get("omega_stamp_check") is True else "none") + " " + ctx.user.identity + "\\n")
`;
const RAISE_CREATE = `    if ctx.resource == "threads" and ctx.action == "create":
        raise Exception("create handler failed")
`;
// A: the add-owner idiom on every resource. B: a plain owner filter. C: the add-owner idiom on threads only.
const VARIANTS = {
  A: `${HEAD}\n@auth.on\nasync def owner(ctx: Auth.types.AuthContext, value: dict):\n${ADD_OWNER}`,
  B: `${HEAD}\n@auth.on\nasync def owner(ctx: Auth.types.AuthContext, value: dict):\n    return {"owner": ctx.user.identity}\n`,
  C: `${HEAD}\n@auth.on.threads\nasync def owner(ctx: Auth.types.AuthContext, value: dict):\n${ADD_OWNER}`,
  D: TIERED(`        return {"tier": "admin"}`),
  E: TIERED(`        return False if ctx.user.identity == "bob" else {"tier": "admin"}`),
  LA: `${HEAD}\n@auth.on\nasync def owner(ctx: Auth.types.AuthContext, value: dict):\n${ASK_LOG}${ADD_OWNER}`,
  LD: TIERED(`        return {"tier": "admin"}`, ASK_LOG),
  LDR: TIERED(`        return {"tier": "admin"}`, ASK_LOG + RAISE_CREATE),
  // The filter for all, and LangGraph's own example of a Store handler beside it.
  S: `${HEAD}
@auth.on
async def owner(ctx, value):
${ADD_OWNER}
@auth.on.store
async def own_namespace(ctx, value):
    namespace = value["namespace"]
    assert namespace and namespace[0] == ctx.user.identity, "Not authorized"
`
} as const;
type Variant = keyof typeof VARIANTS;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function provisionedPython(): string {
  const python = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
  if (!path.isAbsolute(python) || path.basename(path.dirname(python)) !== "bin" ||
      !existsSync(python) || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  execFileSync(python, ["-I", "-B", "-c", "import langgraph_sdk, langgraph"], { timeout: 15_000, stdio: "pipe" });
  return python;
}

interface TsAuth { readonly auth: ServeAuthHandlers; readonly authenticate: ServeAuthenticate }
async function serve(variant: Variant | undefined, ts?: TsAuth) {
  const python = provisionedPython();
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "project-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await symlink(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
  await writeFile(path.join(root, "graph.py"), GRAPH);
  if (variant !== undefined) await writeFile(path.join(root, "auth.py"), VARIANTS[variant]);
  await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:agent", plain: "./graph.py:plain" }, ...(variant === undefined ? {} : { auth: { path: "./auth.py:auth" } }) }));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  const { startAgentServer } = await import("./agent-server.js");
  const { mintServeToken } = await import("./token.js");
  const env = { PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false" };
  const handle = await startAgentServer({ projectPath: root, port: 0, token: mintServeToken(), storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [], ...(ts === undefined ? {} : { auth: ts.auth, authenticate: ts.authenticate }) });
  cleanups.push(() => handle.close());
  const call = async (method: string, route: string, who?: string, body?: unknown) => {
    const response = await fetch(`${handle.url}${route}`, { method, headers: {
      ...(who === undefined ? {} : { authorization: `Bearer ${who}-token` }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let parsed: any;
    try { parsed = text === "" ? undefined : JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed };
  };
  for (let tries = 0; (await call("GET", "/health")).status !== 200; tries++) {
    expect(tries, JSON.stringify(handle.project.entries)).toBeLessThan(60);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return Object.assign(call, { root });
}

const graphIds = (list: any[]) => list.map(item => item.graph_id).sort();

describe.skipIf(!ready)("a global owner filter answers over the LangGraph wire", () => {
  for (const variant of ["A", "B", "C"] as const) {
    it(`WIRE-AUTH-OWNER-STATELESS-RUN ${variant} a stateless run answers, and a kept pause is the caller's`, async () => {
      const call = await serve(variant);
      // langgraph dev: runs.wait(None, "plain") 200 with {steps: ["first"]} for alice; the interrupting graph's kept thread is alice's only.
      const wait = await call("POST", "/runs/wait", "alice", { assistant_id: "plain", input: { steps: [] } });
      expect(wait.status, JSON.stringify(wait.body)).toBe(200);
      expect(wait.body).toMatchObject({ steps: ["first"] });
      const stream = await call("POST", "/runs/stream", "alice", { assistant_id: "plain", input: { steps: [] }, stream_mode: "values" });
      expect(stream.status).toBe(200);
      const before = await call("POST", "/threads/search", "alice", {});
      const paused = await call("POST", "/runs/wait", "alice", { assistant_id: "agent", input: { steps: [] } });
      expect(paused.status, JSON.stringify(paused.body)).toBe(200);
      const idsOf = (answer: { body: any }) => (answer.body as Array<{ thread_id: string }>).map(thread => thread.thread_id);
      const after = await call("POST", "/threads/search", "alice", {});
      const kept = idsOf(after).filter(id => !idsOf(before).includes(id));
      expect(kept).toHaveLength(1);
      expect(idsOf(await call("POST", "/threads/search", "bob", {}))).not.toContain(kept[0]);
      expect((await call("GET", `/threads/${kept[0]}`, "bob")).status).toBe(404);
    }, 90_000);
  }

  for (const variant of ["A", "B"] as const) {
    it(`WIRE-AUTH-OWNER-ASSISTANT-SEARCH ${variant} search and count answer, and list only the caller's assistants`, async () => {
      const call = await serve(variant);
      // langgraph dev: search 200 [] and count 0 for both users before a create (a system assistant's metadata carries no owner);
      // after alice's create, alice's search lists it and counts 1, bob's search is [] and counts 0.
      for (const who of ["alice", "bob"]) {
        expect(await call("POST", "/assistants/search", who, {})).toMatchObject({ status: 200, body: [] });
        expect(await call("POST", "/assistants/count", who, {})).toMatchObject({ status: 200, body: 0 });
      }
      const created = await call("POST", "/assistants", "alice", { graph_id: "plain", name: "alice-asst", if_exists: "do_nothing" });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const mine = await call("POST", "/assistants/search", "alice", {});
      expect(mine.status).toBe(200);
      expect(graphIds(mine.body)).toEqual(["plain"]);
      expect(mine.body[0].assistant_id).toBe(created.body.assistant_id);
      expect(await call("POST", "/assistants/count", "alice", {})).toMatchObject({ status: 200, body: 1 });
      expect(await call("POST", "/assistants/search", "bob", {})).toMatchObject({ status: 200, body: [] });
      expect(await call("POST", "/assistants/count", "bob", {})).toMatchObject({ status: 200, body: 0 });
    }, 90_000);
  }

  it("WIRE-AUTH-OWNER-ASSISTANT-SEARCH C a threads-only filter lists every graph assistant, as langgraph dev does", async () => {
    const call = await serve("C");
    // langgraph dev under C: search 200 with the system assistants of both graphs for both users; count 2.
    for (const who of ["alice", "bob"]) {
      const listed = await call("POST", "/assistants/search", who, {});
      expect(listed.status).toBe(200);
      expect(graphIds(listed.body)).toEqual(["agent", "plain"]);
      expect(await call("POST", "/assistants/count", who, {})).toMatchObject({ status: 200, body: 2 });
    }
  }, 90_000);

  it.each(["A", "B", "C"] as const)("WC32 Store PUT and GET under owner filter %s", async (variant) => {
    const call = await serve(variant);
    const item = { namespace: ["notes", "alice"], key: "preference", value: { color: "teal" } };
    const put = await call("PUT", "/store/items", "alice", item);
    const get = await call("GET", "/store/items?namespace=notes.alice&key=preference", "alice");
    if (variant === "C") {
      expect(put).toStrictEqual({ status: 204, body: undefined });
      expect(get).toStrictEqual({ status: 200, body: { ...item, created_at: expect.any(String), updated_at: expect.any(String) } });
    } else {
      const failure = { status: 500, body: { detail: "Internal Server Error" } };
      expect(put).toEqual(failure);
      expect(get).toEqual(failure);
    }
  }, 90_000);

  it("a store handler that checks the namespace opens each caller's own part of the Store and nothing else", async () => {
    const call = await serve("S");
    const item = (who: string) => ({ namespace: [who, "prefs"], key: "color", value: { of: who } });
    for (const who of ["alice", "bob"]) {
      expect(await call("PUT", "/store/items", who, item(who))).toEqual({ status: 204, body: undefined });
      expect((await call("GET", `/store/items?namespace=${who}.prefs&key=color`, who)).body).toMatchObject(item(who));
      expect((await call("POST", "/store/items/search", who, { namespace_prefix: [who] })).body.items).toMatchObject([item(who)]);
      expect((await call("POST", "/store/namespaces", who, { prefix: [who] })).body.namespaces).toEqual([[who, "prefs"]]);
    }
    for (const [method, route, body] of [
      ["GET", "/store/items?namespace=bob.prefs&key=color"], ["PUT", "/store/items", { ...item("bob"), value: { of: "alice" } }],
      ["DELETE", "/store/items", { namespace: ["bob", "prefs"], key: "color" }], ["POST", "/store/items/search", { namespace_prefix: ["bob"] }],
      ["POST", "/store/items/search", { namespace_prefix: [] }], ["POST", "/store/namespaces", {}]
    ] as const) {
      const answer = await call(method, route, "alice", body);
      expect(answer.status, `${method} ${route}`).toBe(403);
      expect(JSON.stringify(answer.body)).not.toContain('"of"');
    }
    expect((await call("GET", "/store/items?namespace=bob.prefs&key=color", "bob")).body).toMatchObject(item("bob"));
    // The global owner filter of the same project still decides its threads.
    expect((await call("POST", "/threads/search", "alice", {})).status).toBe(200);
  }, 90_000);

  it("WIRE-AUTH-OWNER-ENTRIES-DIRECT-FAILCLOSED the filter does not turn Studio's entry list into every entry", async () => {
    const call = await serve("A");
    // Studio's own list is not the assistant list: under a filter it answers no entries (or refuses), never every one.
    const direct = await call("GET", "/studio/v1/entries", "alice");
    const entries = direct.status === 200 ? direct.body.entries : [];
    expect(entries).toEqual([]);
    expect((await call("GET", "/studio/v1/entries/plain", "alice")).status).toBeGreaterThanOrEqual(403);
    expect((await call("GET", "/studio/v1/entries", "bob")).body?.entries ?? []).toEqual([]);
  }, 90_000);

  it("WIRE-AUTH-OWNER-ASSISTANT-GET A a graph assistant's reads are hidden from the filtered caller", async () => {
    const call = await serve("A");
    // langgraph dev under A: get, graph, schemas and subgraphs of a graph id are 422 (it wants a UUID) or 404; none answers 200
    // because the system assistant's metadata has no owner. Omega's implicit assistant has the id of its graph: 404.
    for (const route of ["/assistants/plain", "/assistants/plain/graph", "/assistants/plain/schemas", "/assistants/agent/subgraphs"]) {
      expect((await call("GET", route, "alice")).status, route).toBe(404);
    }
  }, 90_000);

  it("WIRE-AUTH-OWNER-ASSISTANT-GET C without a filter on assistants the same reads answer 200", async () => {
    const call = await serve("C");
    for (const route of ["/assistants/plain", "/assistants/plain/graph", "/assistants/plain/schemas", "/assistants/agent/subgraphs"]) {
      expect((await call("GET", route, "alice")).status, route).toBe(200);
    }
  }, 90_000);

  for (const variant of ["A", "B"] as const) {
    it(`WIRE-AUTH-OWNER-ASSISTANT-CREATE ${variant} a created assistant is the creator's`, async () => {
      const call = await serve(variant);
      // langgraph dev under A: create 200; alice reads it, bob gets 404.
      const created = await call("POST", "/assistants", "alice", { graph_id: "plain", name: "alice-asst" });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const id = created.body.assistant_id as string;
      expect((await call("GET", `/assistants/${id}`, "alice")).status).toBe(200);
      expect((await call("GET", `/assistants/${id}`, "bob")).status).toBe(404);
    }, 90_000);
  }

  for (const variant of ["A", "B", "C"] as const) {
    it(`WIRE-AUTH-OWNER-THREAD-RUN ${variant} a run that names a graph runs on the caller's thread only`, async () => {
      const call = await serve(variant);
      // langgraph dev under A: alice's run on her thread 200; bob's on alice's thread 404 ("Thread or assistant not found").
      const thread = await call("POST", "/threads", "alice", {});
      expect(thread.status, JSON.stringify(thread.body)).toBe(200);
      const id = thread.body.thread_id as string;
      const run = await call("POST", `/threads/${id}/runs/wait`, "alice", { assistant_id: "plain", input: { steps: [] } });
      expect(run.status, JSON.stringify(run.body)).toBe(200);
      expect(run.body).toMatchObject({ steps: ["first"] });
      expect((await call("POST", `/threads/${id}/runs/wait`, "bob", { assistant_id: "plain", input: { steps: [] } })).status).toBe(404);
      // A filtered preset of another caller stays hidden when a run names it. Its id (preset_<uuid>) is not UUID-shaped, so the run
      // start answers 422 with the same body as an id that does not exist (under C there is no assistants filter, so bob's run on
      // his own thread names alice's assistant and runs).
      const created = await call("POST", "/assistants", "alice", { graph_id: "plain", name: "alice-asst" });
      expect(created.status).toBe(200);
      const own = await call("POST", "/threads", "bob", {});
      const named = await call("POST", `/threads/${own.body.thread_id}/runs/wait`, "bob", { assistant_id: created.body.assistant_id, input: { steps: [] } });
      expect(named.status, JSON.stringify(named.body)).toBe(variant === "C" ? 200 : 422);
      if (variant !== "C") {
        const absent = await call("POST", `/threads/${own.body.thread_id}/runs/wait`, "bob", { assistant_id: "preset_00000000-0000-4000-8000-000000000000", input: { steps: [] } });
        expect(absent.status).toBe(422);
        expect(named.body).toEqual(absent.body);
        // A UUID-shaped id that resolves to nothing stays 404.
        const uuid = await call("POST", `/threads/${own.body.thread_id}/runs/wait`, "bob", { assistant_id: "00000000-0000-4000-8000-000000000000", input: { steps: [] } });
        expect(uuid.status, JSON.stringify(uuid.body)).toBe(404);
      }
    }, 90_000);
  }

  for (const variant of ["A", "B"] as const) {
    it(`WIRE-AUTH-OWNER-THREAD-HIDDEN ${variant} a run on a thread the caller cannot see answers 404 whatever assistant it names`, async () => {
      const call = await serve(variant);
      const thread = await call("POST", "/threads", "alice", {});
      expect(thread.status, JSON.stringify(thread.body)).toBe(200);
      const id = thread.body.thread_id as string;
      const valid = await call("POST", `/threads/${id}/runs/wait`, "bob", { assistant_id: "plain", input: { steps: [] } });
      const missing = await call("POST", `/threads/${id}/runs/wait`, "bob", { assistant_id: "no-such-graph", input: { steps: [] } });
      const missingUuid = await call("POST", `/threads/${id}/runs/wait`, "bob", { assistant_id: "00000000-0000-4000-8000-000000000000", input: { steps: [] } });
      expect(valid.status, JSON.stringify(valid.body)).toBe(404);
      expect(missing.status, JSON.stringify(missing.body)).toBe(404);
      expect(missingUuid.status, JSON.stringify(missingUuid.body)).toBe(404);
      expect(missing.body).toEqual(valid.body);
      expect(missingUuid.body).toEqual(valid.body);
      // No run was created on alice's thread.
      const runs = await call("GET", `/threads/${id}/runs`, "alice");
      expect(runs.status).toBe(200);
      expect(runs.body).toEqual([]);
    }, 90_000);
  }

  it("WIRE-AUTH-NONOWNER-FILTER-RUN-REFUSED a run naming a graph is refused when the caller's stamp does not satisfy the assistants filter", async () => {
    const call = await serve("D");
    // The same 422 body as a graph that does not exist: neither id is UUID-shaped, so a hidden graph reads as a missing one.
    const unknownThread = await call("POST", "/threads", "alice", {});
    const own = unknownThread.body.thread_id as string;
    const missing = await call("POST", `/threads/${own}/runs/wait`, "alice", { assistant_id: "no-such-graph", input: { steps: [] } });
    expect(missing.status).toBe(422);
    const refused = await call("POST", `/threads/${own}/runs/wait`, "alice", { assistant_id: "plain", input: { steps: [] } });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body).toEqual(missing.body);
    const missingStateless = await call("POST", "/runs/wait", "alice", { assistant_id: "no-such-graph", input: { steps: [] } });
    const stateless = await call("POST", "/runs/wait", "alice", { assistant_id: "plain", input: { steps: [] } });
    expect(missingStateless.status, JSON.stringify(missingStateless.body)).toBe(422);
    expect(stateless.status, JSON.stringify(stateless.body)).toBe(422);
    expect(stateless.body).toEqual(missingStateless.body);
    // No run was created.
    const runs = await call("GET", `/threads/${own}/runs`, "alice");
    expect(runs.status).toBe(200);
    expect(runs.body).toEqual([]);
    const state = await call("GET", `/threads/${own}/state`, "alice");
    expect(state.body?.values ?? {}).toEqual({});
  }, 90_000);

  it("WIRE-AUTH-NONOWNER-FILTER-READS-HIDDEN the same caller does not see the graph as an assistant", async () => {
    const call = await serve("D");
    expect(await call("POST", "/assistants/search", "alice", {})).toMatchObject({ status: 200, body: [] });
    expect(await call("POST", "/assistants/count", "alice", {})).toMatchObject({ status: 200, body: 0 });
    for (const route of ["/assistants/plain", "/assistants/plain/graph", "/assistants/plain/schemas", "/assistants/agent/subgraphs"]) {
      expect((await call("GET", route, "alice")).status, route).toBe(404);
    }
  }, 90_000);

  it("WIRE-AUTH-NONOWNER-FILTER-ADMIN-RUNS a caller whose stamp satisfies the filter runs the graph", async () => {
    const call = await serve("D");
    const thread = await call("POST", "/threads", "carol", {});
    expect(thread.status, JSON.stringify(thread.body)).toBe(200);
    const run = await call("POST", `/threads/${thread.body.thread_id}/runs/wait`, "carol", { assistant_id: "plain", input: { steps: [] } });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    expect(run.body).toMatchObject({ steps: ["first"] });
    const stateless = await call("POST", "/runs/wait", "carol", { assistant_id: "plain", input: { steps: [] } });
    expect(stateless.status, JSON.stringify(stateless.body)).toBe(200);
    expect(stateless.body).toMatchObject({ steps: ["first"] });
  }, 90_000);

  it("WIRE-AUTH-NONOWNER-FILTER-ALLOW-FALSE-HIDES an explicit allow:false still hides the graph from a run", async () => {
    const call = await serve("E");
    const thread = await call("POST", "/threads", "bob", {});
    expect(thread.status, JSON.stringify(thread.body)).toBe(200);
    // A run start naming a graph the caller may not read answers 422, with the body of a missing graph id.
    const hidden = await call("POST", `/threads/${thread.body.thread_id}/runs/wait`, "bob", { assistant_id: "plain", input: { steps: [] } });
    const absent = await call("POST", `/threads/${thread.body.thread_id}/runs/wait`, "bob", { assistant_id: "no-such-graph", input: { steps: [] } });
    expect(hidden.status, JSON.stringify(hidden.body)).toBe(422);
    expect(absent.status, JSON.stringify(absent.body)).toBe(422);
    expect(hidden.body).toEqual(absent.body);
    const hiddenStateless = await call("POST", "/runs/wait", "bob", { assistant_id: "plain", input: { steps: [] } });
    expect(hiddenStateless.status, JSON.stringify(hiddenStateless.body)).toBe(422);
    expect(hiddenStateless.body).toEqual(absent.body);
    expect((await call("GET", "/assistants/plain", "bob")).status).toBe(403);
    const carol = await call("POST", "/runs/wait", "carol", { assistant_id: "plain", input: { steps: [] } });
    expect(carol.status, JSON.stringify(carol.body)).toBe(200);
  }, 90_000);
});

// The stamp check a run makes to learn the caller's stamp (the create decision that a filtered entry's run is scoped by) is not a real
// thread create: it is marked, asked once per request, never asked by a search, and the marker is set by the server only.
describe.skipIf(!ready)("the stamp check is marked and asked once per request", () => {
  type Served = Awaited<ReturnType<typeof serve>>;
  const readLog = async (call: Served) => { try { return await readFile(path.join(call.root, "ask.log"), "utf8"); } catch { return ""; } };
  /** The ask.log lines this one request added: [resource, action, marker, identity]. */
  const slice = async (call: Served, run: () => Promise<{ status: number; body: any }>) => {
    const before = (await readLog(call)).length;
    const answer = await run();
    const added = (await readLog(call)).slice(before).split("\n").filter(line => line !== "").map(line => line.split(" "));
    return { answer, added };
  };
  const creates = (added: string[][], marker: "marker" | "none") => added.filter(line => line[0] === "threads" && line[1] === "create" && line[2] === marker);
  const wait = (graph: string) => ({ assistant_id: graph, input: { steps: [] } });

  for (const variant of ["LA", "LD"] as const) {
    it(`WIRE-AUTH-STAMP-PROBE-SEARCH-NO-CREATE ${variant} assistants search and count do not ask threads create`, async () => {
      const call = await serve(variant);
      for (const route of ["/assistants/search", "/assistants/count"]) {
        const { answer, added } = await slice(call, () => call("POST", route, "alice", {}));
        expect(answer.status, route).toBe(200);
        expect(creates(added, "none").length + creates(added, "marker").length, `${route}: ${JSON.stringify(added)}`).toBe(0);
      }
    }, 90_000);
  }

  it("WIRE-AUTH-STAMP-PROBE-SEARCH-CREATE-RAISES a create handler that raises does not turn assistants search or count into a 404", async () => {
    const call = await serve("LDR");
    // Search and count are gated by read decisions, not by the create handler's health: alice's list is the presets she may read (none).
    expect(await call("POST", "/assistants/search", "alice", {})).toMatchObject({ status: 200, body: [] });
    expect(await call("POST", "/assistants/count", "alice", {})).toMatchObject({ status: 200, body: 0 });
  }, 90_000);

  it("WIRE-AUTH-STAMP-PROBE-RUN-MARKED a run naming a filtered graph asks threads create once, marked", async () => {
    const call = await serve("LD");
    const thread = await call("POST", "/threads", "carol", {});
    expect(thread.status, JSON.stringify(thread.body)).toBe(200);
    const own = await slice(call, () => call("POST", `/threads/${thread.body.thread_id}/runs/wait`, "carol", wait("plain")));
    const stateless = await slice(call, () => call("POST", "/runs/wait", "carol", wait("plain")));
    for (const [name, got] of [["thread run", own], ["stateless run", stateless]] as const) {
      expect(got.answer.status, `${name}: ${JSON.stringify(got.answer.body)}`).toBe(200);
      expect(creates(got.added, "none"), `${name}: ${JSON.stringify(got.added)}`).toHaveLength(0);
      expect(creates(got.added, "marker"), `${name}: ${JSON.stringify(got.added)}`).toHaveLength(1);
    }
  }, 90_000);

  it("WIRE-AUTH-STAMP-PROBE-REAL-CREATE-UNMARKED a real POST /threads is asked unmarked, and never marked", async () => {
    const call = await serve("LD");
    const { answer, added } = await slice(call, () => call("POST", "/threads", "carol", {}));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(creates(added, "none").length, JSON.stringify(added)).toBeGreaterThanOrEqual(1);
    expect(creates(added, "marker"), JSON.stringify(added)).toHaveLength(0);
  }, 90_000);

  it("WIRE-AUTH-STAMP-PROBE-CLIENT-MARKER-IGNORED a marker the client sends changes no decision and no log line", async () => {
    const call = await serve("LD");
    const forged = { stampCheck: true, omega_stamp_check: true };
    const thread = await call("POST", "/threads", "carol", {});
    expect(thread.status).toBe(200);
    const id = thread.body.thread_id as string;
    const plainCreate = await slice(call, () => call("POST", "/threads", "carol", {}));
    const forgedCreate = await slice(call, () => call("POST", "/threads", "carol", { metadata: { ...forged } }));
    const plainRun = await slice(call, () => call("POST", `/threads/${id}/runs/wait`, "carol", wait("plain")));
    const forgedRun = await slice(call, () => call("POST", `/threads/${id}/runs/wait`, "carol", { ...wait("plain"), metadata: { ...forged }, config: { configurable: { ...forged } } }));
    const plainStateless = await slice(call, () => call("POST", "/runs/wait", "alice", wait("plain")));
    const forgedStateless = await slice(call, () => call("POST", "/runs/wait", "alice", { ...wait("plain"), metadata: { ...forged } }));
    // A forged field the wire does not know is refused before any decision, so it cannot reach a handler either.
    expect((await call("POST", "/threads", "carol", { ...forged })).status).toBe(422);
    expect(forgedCreate.answer.status, JSON.stringify(forgedCreate.answer.body)).toBe(plainCreate.answer.status);
    expect(forgedCreate.added).toEqual(plainCreate.added);
    expect(forgedRun.answer.status, JSON.stringify(forgedRun.answer.body)).toBe(plainRun.answer.status);
    expect(forgedRun.added).toEqual(plainRun.added);
    expect(forgedStateless.answer.status, JSON.stringify(forgedStateless.answer.body)).toBe(plainStateless.answer.status);
    expect(forgedStateless.answer.body).toEqual(plainStateless.answer.body);
    expect(forgedStateless.added).toEqual(plainStateless.added);
    // A real create stays unmarked whatever the client sent.
    expect(creates(forgedCreate.added, "marker")).toHaveLength(0);
    expect(creates(forgedCreate.added, "none").length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("WIRE-AUTH-STAMP-PROBE-NO-CROSS-CALLER each caller's run gets its own decision and its own one ask, in sequence and concurrently", async () => {
    const call = await serve("LD");
    const asked = (added: string[][], who: string) => creates(added, "marker").filter(line => line[3] === who);
    // carol's stamp (admin) satisfies the filter and runs; alice's (user) does not and is refused as an unknown graph.
    const expected: Record<string, number> = { carol: 200, alice: 422 };
    for (const who of ["carol", "alice", "carol", "alice"]) {
      const { answer, added } = await slice(call, () => call("POST", "/runs/wait", who, wait("plain")));
      expect(answer.status, `${who}: ${JSON.stringify(answer.body)}`).toBe(expected[who]);
      expect(asked(added, who), `${who}: ${JSON.stringify(added)}`).toHaveLength(1);
      expect(creates(added, "marker"), `${who}: ${JSON.stringify(added)}`).toHaveLength(1);
      expect(creates(added, "none"), `${who}: ${JSON.stringify(added)}`).toHaveLength(0);
    }
    for (let round = 0; round < 3; round++) {
      const { answer: both, added } = await slice(call, async () => {
        const answers = await Promise.all([call("POST", "/runs/wait", "carol", wait("plain")), call("POST", "/runs/wait", "alice", wait("plain"))]);
        return { status: 200, body: answers };
      });
      const [carol, alice] = both.body as Array<{ status: number; body: unknown }>;
      expect(carol!.status, JSON.stringify(carol!.body)).toBe(200);
      expect(alice!.status, JSON.stringify(alice!.body)).toBe(422);
      expect(asked(added, "carol"), JSON.stringify(added)).toHaveLength(1);
      expect(asked(added, "alice"), JSON.stringify(added)).toHaveLength(1);
      expect(creates(added, "none"), JSON.stringify(added)).toHaveLength(0);
    }
  }, 120_000);
});

describe.skipIf(!ready)("the stamp check over a raw handler", () => {
  const user = (id: string) => ({ kind: "user" as const, id, attributes: {} });
  const authenticate: ServeAuthenticate = request => {
    const header = request.headers.authorization;
    const who = typeof header === "string" ? /^Bearer (\w+)-token$/.exec(header)?.[1] : undefined;
    return who === undefined ? null : user(who);
  };
  const stampCheckOf = (request: unknown) => (request as unknown as Record<string, unknown>).stampCheck;

  it("WIRE-AUTH-STAMP-PROBE-TS-FIELD a raw handler sees stampCheck on the stamp check and on no real create", async () => {
    const seen: Array<{ operationId: string; stampCheck: unknown }> = [];
    const auth: ServeAuthHandlers = { "*": request => {
      seen.push({ operationId: request.operationId, stampCheck: stampCheckOf(request) });
      if (request.operationId === "getEntry" || request.operationId === "listEntries") {
        return { allow: false, status: 404, reason: SERVE_ENTRY_FILTER_REASON, entryFilter: { tier: "admin" } };
      }
      return { allow: true, ...(request.operationId === "createThread" ? { metadata: { tier: "admin" } } : {}) };
    } };
    const call = await serve(undefined, { auth, authenticate });
    const forged = { stampCheck: true, omega_stamp_check: true };
    const real = await call("POST", "/threads", "carol", { metadata: { ...forged } });
    expect(real.status, JSON.stringify(real.body)).toBe(200);
    const created = seen.filter(item => item.operationId === "createThread");
    expect(created.length).toBeGreaterThanOrEqual(1);
    expect(created.map(item => item.stampCheck), "no real create carries the marker, whatever the client sent").toEqual(created.map(() => undefined));
    seen.length = 0;
    const run = await call("POST", "/runs/wait", "carol", { assistant_id: "plain", input: { steps: [] } });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    const probes = seen.filter(item => item.operationId === "createThread");
    expect(probes, JSON.stringify(seen)).toHaveLength(1);
    expect(probes[0]!.stampCheck).toBe(true);
  }, 90_000);

  it("WIRE-AUTH-STAMP-PROBE-READ-RAISES-HIDES-ONE a read handler that raises for one preset hides that preset only", async () => {
    let bad = "";
    const auth: ServeAuthHandlers = { "*": request => {
      if (request.operationId === "getEntry" || request.operationId === "listEntries") {
        return { allow: false, status: 404, reason: SERVE_ENTRY_FILTER_REASON, entryFilter: { owner: request.principal.id } };
      }
      if (request.operationId === "getPreset" && bad !== "" && request.pathname.endsWith(`/${bad}`)) throw new Error("read handler failed");
      return { allow: true };
    } };
    const call = await serve(undefined, { auth, authenticate });
    const first = await call("POST", "/assistants", "alice", { graph_id: "plain", name: "first-asst" });
    const second = await call("POST", "/assistants", "alice", { graph_id: "plain", name: "second-asst" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    bad = first.body.assistant_id as string;
    const listed = await call("POST", "/assistants/search", "alice", {});
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const byId = new Map((listed.body as any[]).map(item => [item.assistant_id as string, item]));
    expect([...byId.keys()].sort()).toEqual([bad, second.body.assistant_id as string].sort());
    // The preset whose read raised is a bare id, graph and name; the other keeps its full body.
    expect(Object.keys(byId.get(bad)!).sort()).toEqual(["assistant_id", "graph_id", "name"]);
    expect(Object.keys(byId.get(second.body.assistant_id)!).length).toBeGreaterThan(3);
  }, 90_000);

  it("WIRE-AUTH-STAMP-PROBE-SEARCH-READ-FAILS-404 a search-level read decision that raises still answers the hidden 404", async () => {
    // The front's admission and the mount's read refuse with the entry filter (asks 1 and 2); the read decision that follows (decisionFilter, ask 3) raises.
    const asked = new Map<string, number>();
    const auth: ServeAuthHandlers = { "*": request => {
      if (request.operationId === "listEntries") {
        asked.set(request.pathname, (asked.get(request.pathname) ?? 0) + 1);
        if (asked.get(request.pathname)! >= 3) throw new Error("read handler failed");
        return { allow: false, status: 404, reason: SERVE_ENTRY_FILTER_REASON, entryFilter: { owner: request.principal.id } };
      }
      return { allow: true };
    } };
    const call = await serve(undefined, { auth, authenticate });
    for (const route of ["/assistants/search", "/assistants/count"]) {
      asked.clear();
      const answer = await call("POST", route, "alice", {});
      expect(answer.status, `${route}: ${JSON.stringify(answer.body)}`).toBe(404);
    }
  }, 90_000);
});
