// The official langgraph_sdk Python client (sync and async) against omega serve's LangGraph-wire mount on loopback, with
// real Python LangGraph graphs (an interrupt, a subgraph, a streaming model node). One row per client method: the driver
// reports what each call did and this file pins the answer. Deterministic, no model calls; opt in only on a provisioned
// runtime (OMEGA_CLOUD_PROCESS_TESTS, Linux, PYTHON or $HOME/py312/bin/python with the pinned langgraph-sdk installed).
// The matrix in test/langgraph-sdk-conformance.md lists every row.
import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const run = promisify(execFile);
const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const HERE = fileURLToPath(new URL("./langgraph-sdk-conformance/", import.meta.url));
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: the langgraph_sdk conformance suite requires OMEGA_CLOUD_PROCESS_TESTS, Linux, built workspace and provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

interface Row { outcome: "pass" | "error"; status: number | null; detail: string }
type Expected = "pass" | { refused: number };

// The documented refusals: a row listed here must answer exactly that status; every other row must pass.
const REFUSED: Record<string, Expected> = {
  "assistants.update[name]": { refused: 422 },
  "threads.prune[keep_latest]": { refused: 422 },
  "runs.delete": { refused: 409 },
  // The reference answers 422 too, with a reason text of its own.
  "crons.create[bad_schedule]": { refused: 422 },
  // The reference accepts these; each is a documented limit of this server ("refused by design", README "Crons and the store").
  "crons.create[webhook]": { refused: 422 },
  "crons.create[stream_mode]": { refused: 422 },
  "crons.search[sort_by=updated_at]": { refused: 422 },
  "crons.search[limit=101]": { refused: 422 },
  "store.search_items[limit=101]": { refused: 422 },
  "store.put_item[ttl=0]": { refused: 422 },
  "store.list_namespaces[max_depth=0]": { refused: 422 }
};

// Rows that need a Studio capability the mount cannot invent. `threads.join_stream` and `threads.stream`
// (the v3 thread-stream protocol over SSE, POST /threads/{id}/commands and POST /threads/{id}/stream/events)
// are served now and must pass; `threads.stream`'s own contract suite is langgraph-sdk-v3.integration.test.ts.
const NEEDS_STUDIO = new Set<string>([]);

const SURFACES = ["assistants", "threads", "runs", "crons", "store"] as const;
const FLAVORS = ["sync", "async"] as const;

describe.skipIf(!ready)("langgraph_sdk (Python) against the LangGraph-wire mount", () => {
  let handle: AgentServerHandle | undefined;
  let root = "";
  let token = "";
  let interpreter = "";
  let env: Record<string, string> = {};

  beforeAll(async () => {
    interpreter = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
    if (!path.isAbsolute(interpreter) || path.basename(path.dirname(interpreter)) !== "bin" ||
        !existsSync(interpreter) || !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
      throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
    }
    const parent = path.join(REPO, ".omega", "langgraph-sdk-conformance");
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(path.join(parent, "project-"));
    env = {
      PATH: [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false", LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    const [langgraph, installed] = execFileSync(interpreter, ["-I", "-B", "-c",
      "import sys, importlib.metadata as m, langgraph, langchain_core, aiosqlite; assert sys.version_info[:3] == (3, 12, 3), sys.version; print(m.version('langgraph'), m.version('langgraph-sdk'))"],
      { cwd: root, env, timeout: 15_000, encoding: "utf8" }).trim().split(" ");
    // LangGraph 1.3 cannot be installed with the client that belongs to 1.2.
    const lock = langgraph!.startsWith("1.2.") ? "requirements.lock" : "requirements-langgraph-1.3.lock";
    const pinned = /^langgraph-sdk==(\S+)/m.exec(readFileSync(path.join(HERE, lock), "utf8"))?.[1];
    expect(installed, `the installed langgraph-sdk must be the version ${lock} pins`).toBe(pinned);
    await symlink(path.dirname(path.dirname(interpreter)), path.join(root, ".venv"), "dir");
    await writeFile(path.join(root, "graph.py"), readFileSync(path.join(HERE, "graph.py")));
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({
      graphs: { agent: "./graph.py:agent", plain: "./graph.py:plain", slow: "./graph.py:slow" }
    }));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }]
    }));
    token = mintServeToken();
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
  }, 120_000);

  afterAll(async () => {
    try { await handle?.close(); } finally { if (root !== "") await rm(root, { recursive: true, force: true }); }
  });

  const rowsOf = async (flavor: string, surface: string): Promise<Record<string, Row>> => {
    const out = await run(interpreter, ["-I", "-B", path.join(HERE, "driver.py"), handle!.url, token, flavor, surface],
      { cwd: root, env, timeout: 240_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const line = out.stdout.split("\n").find(entry => entry.startsWith("ROWS:"));
    expect(line, out.stdout + out.stderr).toBeDefined();
    return JSON.parse(line!.slice(5));
  };

  for (const flavor of FLAVORS) {
    for (const surface of SURFACES) {
      it(`${flavor} client: every ${surface} method answers as the matrix says`, async () => {
        const rows = await rowsOf(flavor, surface);
        const summary = Object.entries(rows).map(([name, row]) => `${name}: ${row.outcome}${row.status === null ? "" : ` ${row.status}`}`);
        console.info(`${flavor} ${surface}\n  ${summary.join("\n  ")}`);
        const open = (name: string) => NEEDS_STUDIO.has(name);
        const got = Object.fromEntries(Object.entries(rows).map(([name, row]) => {
          if (row.outcome === "pass") return [name, "pass"];
          const refused = REFUSED[name];
          if (typeof refused === "object" && row.status === refused.refused) return [name, refused];
          return [name, open(name) ? "gap" : `${row.status ?? "fail"}: ${row.detail}`];
        }));
        const want = Object.fromEntries(Object.keys(rows).map(name => [name, REFUSED[name] ?? (open(name) ? "gap" : "pass")]));
        expect(got).toEqual(want);
      }, 280_000);
    }
  }
});

// ── Omega agent entries: what a stock LangGraph chat client reads ─────────────────────────────────────────────────────────────
// The same official clients (Python sync and async, JavaScript) against `agent` entries: one on the keyless `echo` model (it answers in
// one piece) and one on a Chat Completions endpoint that streams (a stub on loopback). No outbound connection leaves the machine: every
// client process loads the connect recorder in `langgraph-sdk-conformance/egress-guard`, which refuses any destination that is not
// loopback and logs each attempt; the last test reads that log. The JavaScript rows need LANGGRAPH_JS_SDK_DIR, a directory in which
// @langchain/langgraph-sdk 1.17.0 is installed.
const JS_SDK_DIR = process.env.LANGGRAPH_JS_SDK_DIR;
const AGENTS = ["echoer", "streamer"] as const;
const PIECES = ["The ", "quick ", "brown ", "fox."];

describe.skipIf(!ready)("langgraph SDK clients against Omega agent entries", () => {
  let handle: AgentServerHandle | undefined;
  let stub: Server | undefined;
  let root = "";
  let token = "";
  let interpreter = "";
  let env: Record<string, string> = {};
  let egressLog = "";

  beforeAll(async () => {
    interpreter = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
    if (!path.isAbsolute(interpreter) || !existsSync(interpreter)) throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
    stub = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const base = { id: "chatcmpl-stub", object: "chat.completion.chunk", created: 1, model: "stub-model" };
        const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
        if ((JSON.parse(body || "{}") as { stream?: boolean }).stream !== true) {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: PIECES.join("") }, finish_reason: "stop" }] }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
        let next = 0;
        const timer = setInterval(() => {
          if (next < PIECES.length) { send({ ...base, choices: [{ index: 0, delta: { content: PIECES[next++] }, finish_reason: null }] }); return; }
          clearInterval(timer);
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
          res.end("data: [DONE]\n\n");
        }, 40);
      });
    });
    await new Promise<void>((resolve) => stub!.listen(0, "127.0.0.1", resolve));
    const stubPort = (stub.address() as { port: number }).port;
    const parent = path.join(REPO, ".omega", "langgraph-sdk-conformance");
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(path.join(parent, "agents-"));
    egressLog = path.join(root, "egress.log");
    await writeFile(egressLog, "");
    await writeFile(path.join(root, "agent.ts"), [
      'import { agent, chatCompletionsModel, createOmega, InMemoryTraceSink } from "@omega/core";',
      'export const echoer = agent({ id: "echoer", name: "Echoer", instructions: "Answer briefly.", model: "echo" });',
      'export const streamer = agent({ id: "streamer", name: "Streamer", instructions: "Answer briefly.", model: "stub" });',
      `const stub = chatCompletionsModel({ id: "stub", model: "stub-model", baseUrl: "http://127.0.0.1:${stubPort}/v1", apiKey: "generated-in-scratch" });`,
      "export const app = createOmega({ providers: [stub], agents: [echoer, streamer], trace: new InMemoryTraceSink() });", ""
    ].join("\n"));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      name: "agent-stream", entries: [
        { id: "echoer", kind: "agent", module: "./agent.ts", export: "echoer" }, { id: "streamer", kind: "agent", module: "./agent.ts", export: "streamer" }]
    }));
    const guard = path.join(HERE, "egress-guard");
    env = {
      PATH: [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8", EGRESS_LOG: egressLog,
      NODE_OPTIONS: `--require ${path.join(guard, "egress-guard.cjs")}`, PYTHONPATH: guard,
      HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "localhost,127.0.0.1,::1",
      LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    token = mintServeToken();
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(root, "serve.sqlite"), env, workerExecArgv: [] });
  }, 120_000);

  afterAll(async () => {
    try { await handle?.close(); } finally {
      await new Promise<void>((resolve) => { if (stub === undefined) resolve(); else stub.close(() => resolve()); });
      if (root !== "") await rm(root, { recursive: true, force: true });
    }
  });

  const rowsFrom = (stdout: string, stderr: string): Record<string, Row & { detail: string }> => {
    const line = stdout.split("\n").find((entry) => entry.startsWith("ROWS:"));
    expect(line, stdout + stderr).toBeDefined();
    return JSON.parse(line!.slice(5));
  };
  const expectAllPass = (rows: Record<string, Row>, names: readonly string[]) => {
    expect(Object.keys(rows).sort()).toEqual([...names].sort());
    expect(Object.fromEntries(Object.entries(rows).map(([name, entry]) => [name, entry.outcome === "pass" ? "pass" : `${entry.status ?? "fail"}: ${entry.detail}`])))
      .toEqual(Object.fromEntries(names.map((name) => [name, "pass"])));
  };
  const PYTHON_ROWS = ["runs.stream[messages-tuple]", "runs.stream[messages]", "threads.get_state[messages]", "runs.stream[values][messages]"];

  for (const flavor of FLAVORS) {
    for (const assistant of AGENTS) {
      it(`${flavor} client, ${assistant}: messages-tuple and messages carry the reply, and the thread state carries the turns`, async () => {
        const out = await run(interpreter, ["-P", "-B", path.join(HERE, "agent-driver.py"), handle!.url, token, flavor, assistant],
          { cwd: root, env, timeout: 240_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
        const rows = rowsFrom(out.stdout, out.stderr);
        console.info(`${flavor} ${assistant}\n  ${Object.entries(rows).map(([name, entry]) => `${name}: ${entry.outcome} ${entry.detail}`).join("\n  ")}`);
        expectAllPass(rows, PYTHON_ROWS);
      }, 280_000);
    }
  }

  it.skipIf(JS_SDK_DIR === undefined)("@langchain/langgraph-sdk: the same rows, and a useStream-style consumer renders the reply", async () => {
    for (const assistant of AGENTS) {
      const out = await run(process.execPath, [path.join(HERE, "agent-stream.mjs"), handle!.url, token, assistant],
        { cwd: JS_SDK_DIR, env: { ...env, LANGGRAPH_JS_SDK_DIR: JS_SDK_DIR! }, timeout: 240_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      const rows = rowsFrom(out.stdout, out.stderr);
      console.info(`js ${assistant}\n  ${Object.entries(rows).map(([name, entry]) => `${name}: ${entry.outcome} ${entry.detail}`).join("\n  ")}`);
      expectAllPass(rows, ["runs.stream[messages-tuple]", "runs.stream[messages]", "threads.getState[messages]", "useStream-style consumer renders the reply"]);
    }
  }, 280_000);

  it.skipIf(JS_SDK_DIR === undefined)("@langchain/langgraph-sdk: a thread join replays stored turns before following a live run", async () => {
    const out = await run(process.execPath, [path.join(HERE, "thread-join.mjs"), handle!.url, token],
      { cwd: JS_SDK_DIR, env: { ...env, LANGGRAPH_JS_SDK_DIR: JS_SDK_DIR! }, timeout: 120_000, encoding: "utf8" });
    expectAllPass(rowsFrom(out.stdout, out.stderr), ["default", "messages-tuple", "messages", "values", "run_modes", "messages-tuple,values", "unsupported"]
      .map((mode) => `threads.joinStream[${mode}]`));
  }, 130_000);

  it("a streaming model's first chunk reaches the client before the model finishes", async () => {
    const out = await run(interpreter, ["-P", "-B", path.join(HERE, "agent-driver.py"), handle!.url, token, "async", "streamer"],
      { cwd: root, env, timeout: 240_000, encoding: "utf8" });
    const timing = JSON.parse(rowsFrom(out.stdout, out.stderr)["runs.stream[messages-tuple]"]!.detail) as { chunks: number; first_chunk_ms: number; last_chunk_ms: number };
    console.info(`streamer time to first token: ${timing.first_chunk_ms} ms (last chunk ${timing.last_chunk_ms} ms, ${timing.chunks} chunks)`);
    expect(timing.chunks).toBe(PIECES.length);
    expect(timing.first_chunk_ms).toBeLessThan(timing.last_chunk_ms);
  }, 280_000);

  it("no outbound connection except loopback, over every flow above", async () => {
    // The guard refuses what it should: a client that tries a public address is stopped and logged.
    await expect(run(interpreter, ["-P", "-B", "-c", "import socket; socket.create_connection(('api.openai.com', 443), timeout=5)"], { cwd: root, env, encoding: "utf8" }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("egress-guard: refused api.openai.com:443") });
    await expect(run(process.execPath, ["-e", "require('net').connect(443, 'api.openai.com').on('error', (e) => { console.error(e.message); process.exit(3); })"], { cwd: root, env, encoding: "utf8" }))
      .rejects.toMatchObject({ stderr: expect.stringContaining("egress-guard: refused api.openai.com:443") });
    const entries = (await readFile(egressLog, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { host: string; verdict: string });
    const refused = entries.filter((entry) => entry.verdict !== "allow");
    expect(refused.map((entry) => entry.host)).toEqual(["api.openai.com", "api.openai.com"]);
    const allowed = entries.filter((entry) => entry.verdict === "allow");
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed.every((entry) => /^(localhost|127\.\d+\.\d+\.\d+|unix)$/.test(entry.host))).toBe(true);
  });
});
