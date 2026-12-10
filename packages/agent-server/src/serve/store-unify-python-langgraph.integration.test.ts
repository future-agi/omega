// Real serve front/Studio/worker + installed Python LangGraph bridge; deterministic, no model calls.
// The graph's injected BaseStore and HTTP /studio/v1/store must be ONE store for a Python LangGraph project of one or more entries.
// Opt in only on a provisioned cloud runtime. Generated projects and native stores stay in .omega.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: store-unify Python LangGraph integration requires OMEGA_CLOUD_PROCESS_TESTS, Linux, built workspace and provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

// One graph, driven by state: "write" puts through the injected store; "read" reads what HTTP wrote.
const GRAPH = `from typing import Any, TypedDict
from langgraph.config import get_store
from langgraph.graph import StateGraph, START, END

class State(TypedDict, total=False):
    op: str
    tag: str
    seen: Any
    found: Any

async def step(state: State):
    store = get_store()
    op = state.get("op")
    if op == "write":
        await store.aput(("users", "u1"), "from-graph", {"color": "teal", "tag": state.get("tag", "")})
        return {"seen": None}
    if op == "search":
        items = await store.asearch(("docs",), query=state.get("tag", ""), limit=3)
        return {"found": [item.key for item in items]}
    item = await store.aget(("users", "u1"), state.get("tag") or "from-http")
    return {"seen": None if item is None else item.value}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
other = builder.compile()
`;
// Deterministic 2-d embedder: "apple" texts point one way, everything else the other.
const EMBED = `def embed(texts):
    return [[1.0, 0.0] if "apple" in text else [0.0, 1.0] for text in texts]
`;

interface Fixture {
  call(method: string, route: string, body?: unknown): Promise<{ status: number; value: any }>;
  ok(method: string, route: string, body?: unknown): Promise<any>;
  run(entryId: string, input: Record<string, unknown>): Promise<any>;
  /** Close the server and start it again on the same project, data and serve store. */
  restart(): Promise<void>;
  /** Start a second server on the same project, token and serve store; closed with the first. */
  second(): Promise<Pick<Fixture, "call">>;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const pythonPath = () => process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
// The Postgres backend's host inputs, set while the Postgres describe runs: the admin URI file, the key file and the helper
// interpreter (paths only). The bridge child gets only its own role's URI file, never these.
let postgresInputs: Record<string, string> = {};

async function withServer(langgraph: Record<string, unknown>, test: (fixture: Fixture & { root: string }) => Promise<void>,
  extra: Partial<Parameters<typeof startAgentServer>[0]> = {}, graph = GRAPH,
  before: (root: string) => void | Promise<void> = () => undefined): Promise<void> {
  const python = pythonPath();
  if (!path.isAbsolute(python) || path.basename(path.dirname(python)) !== "bin" ||
      !existsSync(python) || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  const parent = path.join(REPO, ".omega", "store-unify");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "python-store-"));
  let handle: AgentServerHandle | undefined;
  const others: AgentServerHandle[] = [];
  try {
    const env = {
      PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false",
      LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false",
      ...postgresInputs
    };
    try {
      execFileSync(python, ["-I", "-B", "-c", "import sys, langgraph, langchain_core, aiosqlite; assert sys.version_info[:3] == (3, 12, 3), sys.version"],
        { cwd: root, env, timeout: 15_000, stdio: "pipe" });
    } catch (error) {
      throw new Error(`SETUP_ERROR: provisioned Python 3.12.3 and LangGraph dependencies required: ${String(error)}`);
    }
    await symlink(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
    await writeFile(path.join(root, "graph.py"), graph);
    await writeFile(path.join(root, "fixture_embed.py"), EMBED);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify(langgraph));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }]
    }));
    await before(root);
    const token = mintServeToken();
    const options = { projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [], ...extra };
    handle = await startAgentServer(options);
    const callOn = (base: () => string) => async (method: string, route: string, body?: unknown) => {
      const response = await fetch(base() + "/studio/v1" + route, {
        method, headers: { authorization: `Bearer ${token}`, prefer: "respond-async",
          ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return { status: response.status, value: await response.json() };
    };
    const call = callOn(() => handle!.url);
    const ok = async (method: string, route: string, body?: unknown) => {
      const { status, value } = await call(method, route, body);
      expect(status >= 200 && status < 300, `${method} ${route}: ${status} ${JSON.stringify(value)}`).toBe(true);
      return value;
    };
    await test({ root, call, ok,
      restart: async () => { await handle!.close(); handle = await startAgentServer(options); },
      second: async () => { const started = await startAgentServer(options); others.push(started); return { call: callOn(() => started.url) }; },
      run: async (entryId, input) => {
        const thread = await ok("POST", "/threads", { entryId });
        const started = await ok("POST", `/threads/${thread.id}/runs`, { input });
        const run = await until(() => ok("GET", `/runs/${started.id}`),
          value => ["succeeded", "failed", "cancelled", "interrupted"].includes(value.status), "terminal Python run");
        expect(run.status, JSON.stringify(run)).toBe("succeeded");
        return run.output;
      } });
  } finally {
    try { for (const other of others) await other.close(); await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

const item = (namespace: string[], key: string) => `/store/items?namespace=${encodeURIComponent(JSON.stringify(namespace))}&key=${encodeURIComponent(key)}`;
const ONE = { graphs: { counter: "./graph.py:agent" } };
const TWO = { graphs: { counter: "./graph.py:agent", second: "./graph.py:other" } };
const TTL = { store: { ttl: { default_ttl: 60, refresh_on_read: false } } };

interface Seed { namespace: string[]; key: string; value: unknown; expiresAt?: number; ttlSeconds?: number }
/** A pre-start hook: the serve table as an earlier server left it (BASE columns), with these rows. */
const seeding = (rows: Seed[]) => async (root: string) => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(root, "serve.sqlite"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS serve_memory_items (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, expires_at INTEGER, created_at TEXT, updated_at TEXT, ttl_seconds INTEGER, index_fields TEXT, revision TEXT, PRIMARY KEY(namespace, key))");
    for (const row of rows) {
      db.prepare("INSERT INTO serve_memory_items (namespace, key, value, expires_at, ttl_seconds, index_fields, revision) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(JSON.stringify(row.namespace), row.key, JSON.stringify(row.value), row.expiresAt ?? null, row.ttlSeconds ?? null, JSON.stringify(["$"]), `seed-${row.key}`);
    }
  } finally { db.close(); }
};
const tableKeys = async (root: string): Promise<string[]> => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(root, "serve.sqlite"), { readOnly: true });
  try { return (db.prepare("SELECT key FROM serve_memory_items ORDER BY key").all() as Array<{ key: string }>).map(row => row.key); }
  finally { db.close(); }
};
const stderrLines = () => {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { lines.push(String(chunk)); return (original as (...args: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
  return { lines, stop: () => { process.stderr.write = original as typeof process.stderr.write; } };
};

// STORE-NESTED-FILTER-SUBSET-HTTP and STORE-NESTED-FILTER-PAGE: a nested object in an HTTP search filter is a recursive subset
// of the stored value, answered by the project Store (SQLite or Postgres), with limit and offset applied after the filter.
// BASE answers 400 (a nested object is refused); each check is an assertion so a refusal fails the case, not the suite.
const NESTED_ITEMS: Record<string, unknown> = { k1: { n: { q: 1 } }, k2: { n: { q: 3 } }, k3: { n: { a: [1, 2] } },
  k4: { n: { q: 3, r: 1 } }, k5: { n: { a: [1, 2, 3] } }, k6: { n: {} }, k7: { m: 1 } };
async function nestedFilterCase(f: { call: (method: string, route: string, body?: unknown) => Promise<{ status: number; value: any }>;
  ok: (method: string, route: string, body?: unknown) => Promise<any> }, namespace: string[] = ["nested", "ns"]) {
  for (const [key, value] of Object.entries(NESTED_ITEMS)) await f.ok("PUT", "/store/items", { namespace, key, value });
  const search = async (filter: unknown, extra: Record<string, unknown> = {}) => {
    const answer = await f.call("POST", "/store/items/search", { namespace_prefix: namespace.slice(0, 1), filter, limit: 20, ...extra });
    expect(answer.status, `${JSON.stringify(filter)}: ${JSON.stringify(answer.value)}`).toBe(200);
    return answer.value.items.map((entry: any) => entry.key);
  };
  expect(await search({ n: { q: 3 } })).toHaveLength(2);
  expect((await search({ n: { q: 3 } })).sort()).toEqual(["k2", "k4"]);
  expect(await search({ n: { q: 3, r: 1 } })).toEqual(["k4"]);
  expect(await search({ n: { a: [1, 2] } })).toEqual(["k3"]);
  expect(await search({ n: { zz: 1 } })).toEqual([]);
  expect((await search({ n: {} })).sort()).toEqual(["k1", "k2", "k3", "k4", "k5", "k6"]);
  const full = await search({ n: { q: 3 } });
  for (const offset of [0, 1, 2]) expect(await search({ n: { q: 3 } }, { limit: 1, offset })).toEqual(full.slice(offset, offset + 1));
  // Guards: shapes the Stores cannot answer identically stay refused, and a dotted field is still a refusal.
  for (const filter of [{ n: { q: { $gt: 2 } } }, { "n.q": 3 }, { n: { "a b": 1 } }]) {
    expect((await f.call("POST", "/store/items/search", { namespace_prefix: namespace.slice(0, 1), filter })).status, JSON.stringify(filter)).toBe(400);
  }
}

describe.skipIf(!ready)("store-unify: one LangGraph Store for a Python project through omega serve", () => {
  it("STORE-NESTED-FILTER-SUBSET-HTTP and STORE-NESTED-FILTER-PAGE: a nested object filter is a subset match on the project Store (SQLite)", async () => {
    await withServer(ONE, async f => { await nestedFilterCase(f); });
  }, 120_000);

  it("STORE-NESTED-FILTER-SCOPE: a scoped caller's nested filter finds no item outside its scope (SQLite)", async () => {
    let scope = ["nested"];
    await withServer(ONE, async f => {
      await f.ok("PUT", "/store/items", { namespace: ["nested", "a"], key: "mine", value: { n: { q: 3 } } });
      await f.ok("PUT", "/store/items", { namespace: ["nested", "b"], key: "theirs", value: { n: { q: 3, r: 1 } } });
      const search = async () => {
        const answer = await f.call("POST", "/store/items/search", { namespace_prefix: ["nested"], filter: { n: { q: 3 } } });
        expect(answer.status, JSON.stringify(answer.value)).toBe(200);
        return answer.value.items.map((entry: any) => entry.key).sort();
      };
      expect(await search()).toEqual(["mine", "theirs"]);
      scope = ["nested", "a"];
      expect(await search()).toEqual(["mine"]);
      scope = ["nested", "b"];
      expect(await search()).toEqual(["theirs"]);
    }, { authenticate: () => ({ kind: "user" as const, id: "alice", attributes: { storeNamespacePrefix: ["nested"] } }),
      storePolicy: () => ({ namespacePrefix: scope }) });
  }, 120_000);

  it("a graph that fails to import answers 503 for PUT and GET and writes nothing to the serve table", async () => {
    await withServer(ONE, async f => {
      const put = await f.call("PUT", "/store/items", { namespace: ["users", "u1"], key: "k", value: { color: "red" } });
      expect(put.status, JSON.stringify(put.value)).toBe(503);
      const query = new URLSearchParams({ namespace: JSON.stringify(["users", "u1"]), key: "k" });
      const get = await f.call("GET", `/store/items?${query}`);
      expect(get.status, JSON.stringify(get.value)).toBe(503);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(f.root, "serve.sqlite"), { readOnly: true });
      try {
        const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='serve_memory_items'").get();
        const rows = table === undefined ? 0 : Number((db.prepare("SELECT count(*) AS n FROM serve_memory_items").get() as { n: number }).n);
        expect(rows).toBe(0);
      } finally { db.close(); }
    }, {}, `import does_not_exist\n${GRAPH}`);
  });

  it("HTTP GET, search and namespaces see the item the graph put through its injected store", async () => {
    await withServer(ONE, async f => {
      await f.run("counter", { op: "write", tag: "t1" });
      const got = await f.ok("GET", item(["users", "u1"], "from-graph"));
      expect(got).toMatchObject({ namespace: ["users", "u1"], key: "from-graph", value: { color: "teal", tag: "t1" }, expiresAt: null });
      expect(typeof got.created_at).toBe("string");
      expect(typeof got.updated_at).toBe("string");
      const found = await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] });
      expect(found.items.map((entry: any) => entry.key)).toEqual(["from-graph"]);
      expect(await f.ok("POST", "/store/namespaces", {})).toEqual([["users", "u1"]]);
    });
  });

  it("the graph reads an item PUT over HTTP, and a HTTP DELETE removes it for the graph", async () => {
    await withServer(ONE, async f => {
      const put = await f.ok("PUT", "/store/items", { namespace: ["users", "u1"], key: "from-http", value: { note: "hi" } });
      expect(put).toMatchObject({ namespace: ["users", "u1"], key: "from-http", value: { note: "hi" }, expiresAt: null });
      expect((await f.run("counter", { op: "read" })).seen).toEqual({ note: "hi" });
      expect(await f.ok("DELETE", item(["users", "u1"], "from-http"))).toEqual({ deleted: true });
      expect((await f.run("counter", { op: "read" })).seen).toBeNull();
      expect((await f.call("DELETE", item(["users", "u1"], "from-http"))).status).toBe(404);
      expect((await f.call("GET", item(["users", "u1"], "from-http"))).status).toBe(404);
    });
  });

  it("a HTTP delete of a graph-written item is seen by the graph (graph -> HTTP -> graph)", async () => {
    await withServer(ONE, async f => {
      await f.run("counter", { op: "write", tag: "gone" });
      expect((await f.run("counter", { op: "read", tag: "from-graph" })).seen).toMatchObject({ tag: "gone" });
      await f.ok("DELETE", item(["users", "u1"], "from-graph"));
      expect((await f.run("counter", { op: "read", tag: "from-graph" })).seen).toBeNull();
    });
  });

  it("store.ttl: a HTTP ttlSeconds put expires on the graph's store clock and reports expiresAt", async () => {
    await withServer({ ...ONE, store: { ttl: { default_ttl: 60, refresh_on_read: false } } }, async f => {
      const before = Date.now();
      const put = await f.ok("PUT", "/store/items", { namespace: ["users", "u1"], key: "from-http", value: { n: 1 }, ttlSeconds: 120 });
      expect(put.expiresAt).toBeGreaterThanOrEqual(before + 110_000);
      expect(put.expiresAt).toBeLessThanOrEqual(Date.now() + 130_000);
      expect((await f.run("counter", { op: "read" })).seen).toEqual({ n: 1 });
      // The graph's default_ttl (60 minutes) applies to its own writes and shows over HTTP.
      await f.run("counter", { op: "write", tag: "ttl" });
      const graphItem = await f.ok("GET", item(["users", "u1"], "from-graph"));
      expect(graphItem.expiresAt).toBeGreaterThan(Date.now() + 50 * 60_000);
    });
  });

  it("without store.ttl a HTTP ttlSeconds put is kept with its expiry, as the child's per-item ttl works without store.ttl", async () => {
    await withServer(ONE, async f => {
      const put = await f.call("PUT", "/store/items", { namespace: ["users", "u1"], key: "from-http", value: { n: 1 }, ttlSeconds: 120 });
      expect(put.status, JSON.stringify(put.value)).toBe(200);
      expect(typeof put.value.expiresAt).toBe("number");
      expect((await f.run("counter", { op: "read" })).seen).toEqual({ n: 1 });
    });
  });

  it("store.index: HTTP query search uses the graph store's own embedder and index", async () => {
    await withServer({ ...ONE, store: { index: { embed: "./fixture_embed.py:embed", dims: 2, fields: ["text"] } } }, async f => {
      await f.ok("PUT", "/store/items", { namespace: ["docs"], key: "fruit", value: { text: "an apple a day" } });
      await f.ok("PUT", "/store/items", { namespace: ["docs"], key: "car", value: { text: "a fast car" } });
      const found = await f.ok("POST", "/store/items/search", { namespace_prefix: ["docs"], query: "apple", limit: 2 });
      expect(found.mode).toBe("semantic");
      expect(found.items.map((entry: any) => entry.key)).toEqual(["fruit", "car"]);
      expect(found.items[0].score).toBeGreaterThan(found.items[1].score);
      expect((await f.run("counter", { op: "search", tag: "apple" })).found).toEqual(["fruit", "car"]);
      // Native vector search scores only limit*2 candidates before OFFSET: a deep page must still be found.
      await f.ok("PUT", "/store/items", { namespace: ["docs"], key: "boat", value: { text: "a slow boat" } });
      const deep = await f.ok("POST", "/store/items/search", { namespace_prefix: ["docs"], query: "apple", limit: 1, offset: 2 });
      expect(deep.items).toHaveLength(1);
      expect((await f.call("PUT", "/store/items", { namespace: ["langgraph", "x"], key: "k", value: {} })).status).toBe(400);
    });
  });

  it("store.index: a nested index path embeds the nested text, as the native Store does", async () => {
    await withServer({ ...TWO, store: { index: { embed: "./fixture_embed.py:embed", dims: 2, fields: ["text"] } } }, async f => {
      await f.ok("PUT", "/store/items", { namespace: ["docs"], key: "fruit", value: { metadata: { title: "an apple a day" }, text: "x" }, index: ["metadata.title"] });
      await f.ok("PUT", "/store/items", { namespace: ["docs"], key: "car", value: { metadata: { title: "a fast car" }, text: "apple" }, index: ["metadata.title"] });
      await f.ok("PUT", "/store/items", { namespace: ["docs"], key: "list", value: { memories: [{ text: "an apple" }, { text: "boat" }] }, index: ["memories[*].text"] });
      const found = await f.ok("POST", "/store/items/search", { namespace_prefix: ["docs"], query: "apple", limit: 3 });
      expect(found.mode).toBe("semantic");
      expect(found.items.slice(0, 2).map((entry: any) => entry.key).sort()).toEqual(["fruit", "list"]);
      expect(found.items[2].key).toBe("car");
    });
  });

  it("I1 two LangGraph entries share the project Store with HTTP and with each other", async () => {
    await withServer(TWO, async f => {
      await f.ok("PUT", "/store/items", { namespace: ["users", "u1"], key: "from-http", value: { note: "http" } });
      expect((await f.run("second", { op: "read" })).seen).toEqual({ note: "http" });
      expect((await f.run("counter", { op: "read" })).seen).toEqual({ note: "http" });
      await f.run("counter", { op: "write", tag: "a" });
      expect(await f.ok("GET", item(["users", "u1"], "from-graph"))).toMatchObject({ value: { color: "teal", tag: "a" } });
      const found = await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] });
      expect(found.items.map((entry: any) => entry.key).sort()).toEqual(["from-graph", "from-http"]);
      expect((await f.run("second", { op: "read", tag: "from-graph" })).seen).toMatchObject({ tag: "a" });
      expect(await f.ok("DELETE", item(["users", "u1"], "from-http"))).toEqual({ deleted: true });
      expect((await f.run("second", { op: "read" })).seen).toBeNull();
    });
  });

  it("a store policy scope narrows HTTP reads of graph-written items in the shared store", async () => {
    let scope = ["users"];
    await withServer(ONE, async f => {
      await f.run("counter", { op: "write", tag: "scoped" });
      await f.ok("PUT", "/store/items", { namespace: ["users", "u2"], key: "mine", value: { n: 2 } });
      expect((await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] })).items.map((entry: any) => entry.key).sort())
        .toEqual(["from-graph", "mine"]);
      scope = ["users", "u2"];
      expect((await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] })).items.map((entry: any) => entry.key)).toEqual(["mine"]);
      expect(await f.ok("POST", "/store/namespaces", {})).toEqual([["users", "u2"]]);
      expect((await f.call("GET", item(["users", "u1"], "from-graph"))).status).toBe(404);
      expect((await f.call("DELETE", item(["users", "u1"], "from-graph"))).status).toBe(404);
      scope = ["users"];
      expect((await f.ok("GET", item(["users", "u1"], "from-graph"))).value).toMatchObject({ tag: "scoped" });
    }, { authenticate: () => ({ kind: "user" as const, id: "alice", attributes: { storeNamespacePrefix: ["users"] } }),
      storePolicy: () => ({ namespacePrefix: scope }) });
  });

  it("I2 a store policy scope narrows HTTP reads of graph-written items with two entries", async () => {
    let scope = ["users"];
    await withServer(TWO, async f => {
      await f.run("counter", { op: "write", tag: "scoped" });
      await f.ok("PUT", "/store/items", { namespace: ["users", "u2"], key: "mine", value: { n: 2 } });
      expect((await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] })).items.map((entry: any) => entry.key).sort())
        .toEqual(["from-graph", "mine"]);
      scope = ["users", "u2"];
      expect((await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] })).items.map((entry: any) => entry.key)).toEqual(["mine"]);
      expect(await f.ok("POST", "/store/namespaces", {})).toEqual([["users", "u2"]]);
      expect((await f.call("GET", item(["users", "u1"], "from-graph"))).status).toBe(404);
      expect((await f.call("DELETE", item(["users", "u1"], "from-graph"))).status).toBe(404);
      scope = ["users"];
      expect((await f.ok("GET", item(["users", "u1"], "from-graph"))).value).toMatchObject({ tag: "scoped" });
    }, { authenticate: () => ({ kind: "user" as const, id: "alice", attributes: { storeNamespacePrefix: ["users"] } }),
      storePolicy: () => ({ namespacePrefix: scope }) });
  });

  it("I3 a graph compiled with its own store reads an HTTP put and its write is read over HTTP, with two entries", async () => {
    const own = GRAPH.replace("agent = builder.compile()", "from langgraph.store.memory import InMemoryStore\nagent = builder.compile(store=InMemoryStore())");
    await withServer(TWO, async f => {
      await f.ok("PUT", "/store/items", { namespace: ["users", "u1"], key: "from-http", value: { note: "http" } });
      expect((await f.run("counter", { op: "read" })).seen).toEqual({ note: "http" });
      await f.run("counter", { op: "write", tag: "own" });
      expect(await f.ok("GET", item(["users", "u1"], "from-graph"))).toMatchObject({ value: { color: "teal", tag: "own" } });
    }, {}, own);
  });

  describe("moving earlier serve-table items into the project Store", () => {
    // No request waits for the move: poll until the serve table holds the expected keys, bounded at 30 s.
    const settled = async (f: { root: string }, keys: string[]) => {
      const deadline = Date.now() + 30_000;
      let seen = await tableKeys(f.root);
      while (JSON.stringify(seen) !== JSON.stringify(keys) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        seen = await tableKeys(f.root);
      }
      expect(seen).toEqual(keys);
    };
    const A: Seed = { namespace: ["users", "u1"], key: "seed-a", value: { note: "A" } };
    const B: Seed = { namespace: ["users", "u1"], key: "seed-b", value: { note: "B" }, expiresAt: 1_000, ttlSeconds: 1 };
    const C: Seed = { namespace: ["users", "u1"], key: "from-graph", value: { note: "table-C" } };

    it("I4 the first request moves a live row; an expired row and a bridge-held key stay; the move does not repeat", async () => {
      await withServer(TWO, async f => {
        await f.run("counter", { op: "write", tag: "t1" });
        await f.call("GET", item(A.namespace, "seed-a"));
        await settled(f, ["from-graph", "seed-b"]);
        expect(await f.ok("GET", item(A.namespace, "seed-a"))).toMatchObject({ value: { note: "A" } });
        expect(await tableKeys(f.root)).toEqual(["from-graph", "seed-b"]);
        expect((await f.run("second", { op: "read", tag: "seed-a" })).seen).toEqual({ note: "A" });
        expect((await f.run("counter", { op: "read", tag: "seed-a" })).seen).toEqual({ note: "A" });
        expect((await f.call("GET", item(B.namespace, "seed-b"))).status).toBe(404);
        expect(await f.ok("GET", item(C.namespace, "from-graph"))).toMatchObject({ value: { color: "teal", tag: "t1" } });
        expect(await tableKeys(f.root)).toEqual(["from-graph", "seed-b"]);
        expect(await f.ok("DELETE", item(A.namespace, "seed-a"))).toEqual({ deleted: true });
        await f.restart();
        expect((await f.call("GET", item(A.namespace, "seed-a"))).status).toBe(404);
        expect(await tableKeys(f.root)).toEqual(["from-graph", "seed-b"]);
      }, {}, GRAPH, seeding([A, B, C]));
    });

    it("I4 a one-entry project moves the row the same way", async () => {
      await withServer(ONE, async f => {
        await f.call("GET", item(A.namespace, "seed-a"));
        await settled(f, ["seed-b"]);
        expect(await f.ok("GET", item(A.namespace, "seed-a"))).toMatchObject({ value: { note: "A" } });
        expect(await tableKeys(f.root)).toEqual(["seed-b"]);
        expect((await f.run("counter", { op: "read", tag: "seed-a" })).seen).toEqual({ note: "A" });
      }, {}, GRAPH, seeding([A, B]));
    });

    it("I5 the move ignores the caller's scope, and the scope still confines HTTP callers over moved items", async () => {
      let scope = ["users", "u2"];
      const expiresAt = Date.now() + 600_000;
      const rows: Seed[] = [{ namespace: ["users", "u1"], key: "k1", value: { n: 1 }, expiresAt, ttlSeconds: 600 },
        { namespace: ["users", "u2"], key: "k2", value: { n: 2 } }];
      await withServer({ ...TWO, ...TTL }, async f => {
        await f.call("GET", item(["users", "u2"], "k2"));
        await settled(f, []);
        expect((await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] })).items.map((entry: any) => entry.key)).toEqual(["k2"]);
        expect((await f.call("GET", item(["users", "u1"], "k1"))).status).toBe(404);
        expect((await f.call("DELETE", item(["users", "u1"], "k1"))).status).toBe(404);
        expect(await f.ok("POST", "/store/namespaces", {})).toEqual([["users", "u2"]]);
        expect((await f.run("second", { op: "read", tag: "k1" })).seen).toEqual({ n: 1 });
        scope = ["users", "u1"];
        const moved = await f.ok("GET", item(["users", "u1"], "k1"));
        expect(moved).toMatchObject({ namespace: ["users", "u1"], key: "k1", value: { n: 1 } });
        expect(Math.abs(moved.expiresAt - expiresAt)).toBeLessThan(10_000);
      }, { authenticate: () => ({ kind: "user" as const, id: "alice", attributes: { storeNamespacePrefix: ["users"] } }),
        storePolicy: () => ({ namespacePrefix: scope }) }, GRAPH, seeding(rows));
    });

    it("I8 a row with no expiry keeps none under a store.ttl default_ttl, and a row refused for good does not block the Store", async () => {
      const rows: Seed[] = [{ namespace: ["users", "u1"], key: "forever", value: { n: 1 } },
        { namespace: ["dotted.label"], key: "stuck", value: { n: 2 } }];
      await withServer({ ...TWO, store: { ttl: { default_ttl: 0.03, refresh_on_read: false } } }, async f => {
        await f.call("GET", item(["users", "u1"], "forever"));
        await settled(f, ["stuck"]);
        expect(await f.ok("GET", item(["users", "u1"], "forever"))).toMatchObject({ value: { n: 1 }, expiresAt: null });
        await new Promise(resolve => setTimeout(resolve, 4_000));
        expect(await f.ok("GET", item(["users", "u1"], "forever"))).toMatchObject({ value: { n: 1 }, expiresAt: null });
        expect((await f.run("second", { op: "read", tag: "forever" })).seen).toEqual({ n: 1 });
        expect((await f.call("GET", item(["dotted.label"], "stuck"))).status).toBe(400);
      }, {}, GRAPH, seeding(rows));
    });

    it("I6 the move writes one counts-only log line per pass", async () => {
      const spy = stderrLines();
      try {
        await withServer(TWO, async f => {
          await f.call("GET", item(["secret-label"], "absent"));
          await settled(f, []);
          const deadline = Date.now() + 30_000;
          while (!spy.lines.some(line => line.includes("Store move")) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
        }, {}, GRAPH, seeding([{ namespace: ["secret-label"], key: "secret-key", value: { note: "secret-value" } }]));
      } finally { spy.stop(); }
      const moves = spy.lines.filter(line => line.includes("Store move"));
      expect(moves).toHaveLength(1);
      expect(moves[0]).toContain("rows=1 moved=1 kept-bridge-held=0 kept-cap=0 kept-refused=0 kept-unreadable=0 kept-changed=0 kept-failed=0 expired=0");
      for (const line of spy.lines) for (const word of ["secret-label", "secret-key", "secret-value"]) expect(line).not.toContain(word);
    });

    it("I7 a second server cannot start on the same project and serve store, so one server moves every row once", async () => {
      const rows: Seed[] = [1, 2, 3].map(n => ({ namespace: ["users", "u1"], key: `row-${n}`, value: { n } }));
      await withServer(TWO, async f => {
        await f.run("counter", { op: "write", tag: "t1" });
        await expect(f.second()).rejects.toThrow(/in use by another live server/);
        await f.call("GET", item(["users", "u1"], "row-1"));
        await settled(f, []);
        const answers = await Promise.all(["row-1", "row-2", "row-3"].map(key => f.call("GET", item(["users", "u1"], key))));
        expect(answers.map(answer => answer.status), JSON.stringify(answers.map(answer => answer.value))).toEqual([200, 200, 200]);
        const found = await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] });
        expect(found.items.map((entry: any) => entry.key).sort()).toEqual(["from-graph", "row-1", "row-2", "row-3"]);
        expect(await tableKeys(f.root)).toEqual([]);
      }, {}, GRAPH, seeding(rows));
    });
  });
});

// ---- the same serve store authorization, with the bridge child's Store in Postgres (a throwaway pgserver cluster) ----

const POSTGRES_HOLDER = `import sys, pgserver
server = pgserver.get_server(sys.argv[1])
print(server.get_uri(), flush=True)
sys.stdin.read()
server.cleanup()
`;
const COUNT_STORE_ROWS = `import sys, psycopg
with psycopg.connect(sys.argv[1], autocommit=True) as connection:
    schemas = [row[0] for row in connection.execute("SELECT table_schema FROM information_schema.tables WHERE table_name = 'store'")]
    print(sum(connection.execute(f'SELECT count(*) FROM "{schema}".store').fetchone()[0] for schema in schemas))
`;
const postgresReady = ready && (() => {
  try {
    execFileSync(pythonPath(), ["-I", "-B", "-c", "import pgserver, psycopg"], { timeout: 30_000, stdio: "pipe" });
    return true;
  } catch { return false; }
})();
if (ready && !postgresReady) console.info("NOT_RUN: the Postgres-backed store authorization cases need pgserver and psycopg in the provisioned venv");

describe.skipIf(!postgresReady)("store-unify on Postgres: serve store authorization holds for a Postgres-backed LangGraph Store", () => {
  let holder: ChildProcessWithoutNullStreams | undefined;
  let scratch = "";
  let adminUri = "";

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "store-unify-pg-"));
    holder = spawn(pythonPath(), ["-I", "-B", "-c", POSTGRES_HOLDER, path.join(scratch, "cluster")], { stdio: ["pipe", "pipe", "pipe"] });
    adminUri = await new Promise<string>((resolve, reject) => {
      let text = "";
      holder!.stdout.on("data", chunk => { text += String(chunk); if (text.includes("\n")) resolve(text.trim()); });
      holder!.once("exit", () => reject(new Error("SETUP_ERROR: the throwaway Postgres cluster did not start")));
    });
    const admin = path.join(scratch, "admin.uri"), key = path.join(scratch, "key");
    await writeFile(admin, adminUri, { mode: 0o600 });
    await writeFile(key, "k".repeat(48), { mode: 0o600 });
    postgresInputs = { OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH: admin, OMEGA_BRIDGE_POSTGRES_KEY_PATH: key, OMEGA_BRIDGE_POSTGRES_PYTHON: pythonPath() };
  }, 120_000);

  afterAll(async () => {
    postgresInputs = {};
    holder?.stdin.end();
    await new Promise<void>(resolve => { if (holder === undefined || holder.exitCode !== null) resolve(); else holder.once("exit", () => resolve()); });
    await rm(scratch, { recursive: true, force: true });
  }, 60_000);

  const storeRows = (): number => Number(execFileSync(pythonPath(), ["-I", "-B", "-c", COUNT_STORE_ROWS, adminUri], { encoding: "utf8", timeout: 30_000 }).trim());
  const FORBIDDEN = { status: 403, value: { error: { code: "forbidden", message: "Store access refused." } } };
  const user = () => ({ kind: "user" as const, id: "alice", attributes: { storeNamespacePrefix: ["users"] } });

  it("STORE-NESTED-FILTER-SUBSET-HTTP and STORE-NESTED-FILTER-PAGE: a nested object filter is a subset match on the project Store (Postgres)", async () => {
    await withServer(ONE, async f => { await nestedFilterCase(f); });
  }, 180_000);

  it("a scoped allow reads and writes only its namespaces; the rows live in Postgres", async () => {
    let scope: string[] = ["users", "u1"];
    await withServer(ONE, async f => {
      await f.run("counter", { op: "write", tag: "pg" });
      expect(storeRows(), "the graph's Store is in Postgres").toBeGreaterThan(0);
      expect((await f.ok("GET", item(["users", "u1"], "from-graph"))).value).toMatchObject({ tag: "pg" });
      await f.ok("PUT", "/store/items", { namespace: ["users", "u1", "notes"], key: "mine", value: { n: 1 } });
      scope = ["users", "u2"];
      await f.ok("PUT", "/store/items", { namespace: ["users", "u2"], key: "theirs", value: { n: 2 } });
      // Alice-as-u2 neither sees nor changes u1's items.
      expect((await f.call("GET", item(["users", "u1"], "from-graph"))).status).toBe(404);
      expect((await f.call("PUT", "/store/items", { namespace: ["users", "u1"], key: "from-graph", value: { n: 9 } })).status).toBe(404);
      expect((await f.call("DELETE", item(["users", "u1"], "from-graph"))).status).toBe(404);
      expect((await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] })).items.map((entry: any) => entry.key)).toEqual(["theirs"]);
      expect(await f.ok("POST", "/store/namespaces", {})).toEqual([["users", "u2"]]);
      scope = ["users", "u1"];
      expect((await f.ok("GET", item(["users", "u1"], "from-graph"))).value).toMatchObject({ tag: "pg" });
      expect((await f.run("counter", { op: "read", tag: "from-graph" })).seen).toMatchObject({ tag: "pg" });
      expect((await f.ok("POST", "/store/items/search", { namespace_prefix: ["users"] })).items.map((entry: any) => entry.key).sort()).toEqual(["from-graph", "mine"]);
      expect((await f.call("GET", item(["users", "u2"], "theirs"))).status).toBe(404);
    }, { authenticate: user, storePolicy: () => ({ namespacePrefix: scope }) });
  }, 180_000);

  it("an allow without a namespace scope answers 403 for get, search, list_namespaces, put and delete, and changes nothing", async () => {
    let scoped = true;
    await withServer(ONE, async f => {
      await f.run("counter", { op: "write", tag: "pg" });
      const before = storeRows();
      expect(before).toBeGreaterThan(0);
      scoped = false;
      for (const [method, route, body] of [
        ["GET", item(["users", "u1"], "from-graph"), undefined],
        ["POST", "/store/items/search", { namespace_prefix: ["users"] }],
        ["POST", "/store/namespaces", {}],
        ["PUT", "/store/items", { namespace: ["users", "u1"], key: "from-graph", value: { n: 9 } }],
        ["DELETE", item(["users", "u1"], "from-graph"), undefined]
      ] as const) expect(await f.call(method, route, body), `${method} ${route}`).toEqual(FORBIDDEN);
      expect(storeRows(), "a refused request changes no row").toBe(before);
      scoped = true;
      expect((await f.ok("GET", item(["users", "u1"], "from-graph"))).value).toMatchObject({ tag: "pg" });
    }, { authenticate: user, storePolicy: () => (scoped ? { namespacePrefix: ["users"] } : ({} as { namespacePrefix: string[] })) });
  }, 180_000);

  it("P1 with two entries a scoped HTTP put is read by a node of the other entry; the rows live in Postgres", async () => {
    await withServer(TWO, async f => {
      await f.ok("PUT", "/store/items", { namespace: ["users", "u1"], key: "from-http", value: { note: "pg" } });
      expect(storeRows(), "the project Store is in Postgres").toBeGreaterThan(0);
      expect((await f.run("second", { op: "read" })).seen).toEqual({ note: "pg" });
      await f.run("counter", { op: "write", tag: "pg" });
      expect((await f.ok("GET", item(["users", "u1"], "from-graph"))).value).toMatchObject({ tag: "pg" });
    }, { authenticate: user, storePolicy: () => ({ namespacePrefix: ["users", "u1"] }) });
  }, 180_000);

  it("P2 with two entries an allow without a namespace scope answers 403 for get, search, list_namespaces, put and delete, and changes nothing", async () => {
    let scoped = true;
    await withServer(TWO, async f => {
      await f.run("counter", { op: "write", tag: "pg" });
      const before = storeRows();
      expect(before).toBeGreaterThan(0);
      scoped = false;
      for (const [method, route, body] of [
        ["GET", item(["users", "u1"], "from-graph"), undefined],
        ["POST", "/store/items/search", { namespace_prefix: ["users"] }],
        ["POST", "/store/namespaces", {}],
        ["PUT", "/store/items", { namespace: ["users", "u1"], key: "from-graph", value: { n: 9 } }],
        ["DELETE", item(["users", "u1"], "from-graph"), undefined]
      ] as const) expect(await f.call(method, route, body), `${method} ${route}`).toEqual(FORBIDDEN);
      expect(storeRows(), "a refused request changes no row").toBe(before);
      scoped = true;
    }, { authenticate: user, storePolicy: () => (scoped ? { namespacePrefix: ["users"] } : ({} as { namespacePrefix: string[] })) });
  }, 180_000);
});
