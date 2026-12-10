// The LangGraph-wire run `config` as an unmodified RemoteGraph sends it, and what the mount does with each key (recursion_limit,
// tags, metadata, run_name, a configurable echo of the thread id). recursion_limit maps to Studio's metadata.recursionLimit only on
// a Python LangGraph bridge entry; every other key is dropped. REMOTE_GRAPH_CONFIG and PY_DEFAULT_CONFIG are hand-built supersets
// (no SDK sends run_name inside config); the bodies in CAPTURED_REMOTE_GRAPH_BODIES are what the real SDKs POSTed.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { LANGGRAPH_ADMISSIONS, langgraphAdmission, langgraphDetail, langgraphMount } from "./mounts/langgraph/mount.js";
import { fromLangGraphCronCreate, fromLangGraphRunBody, LANGGRAPH_INFO, LangGraphRequestError, matchLangGraphRoute } from "./mounts/langgraph/translate.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const REMOTE_GRAPH_CONFIG = { recursion_limit: 25, tags: ["a", "b"], metadata: { source: "remote", configurable: "x", studioPreset: "y", recursionLimit: 99 },
  run_name: "my-run", configurable: { thread_id: "t-1" } };
const PY_DEFAULT_CONFIG = { tags: [], metadata: {}, recursion_limit: 25, configurable: { thread_id: "t-1", checkpoint_id: null, checkpoint_ns: "" } };

/**
 * Request bodies captured from the real SDKs by pointing an unmodified RemoteGraph at a recording HTTP server (invoke with no
 * config, with thread_id, and with a nested-call config carrying checkpoint_ns, checkpoint_id, checkpoint_map, a pregel-internal
 * key, a user key, tags, metadata, recursion limit): Python langgraph 1.2.22 with langgraph-sdk 0.4.14, and JavaScript
 * @langchain/langgraph 1.7.5 with @langchain/langgraph-sdk 1.17.0. Python drops thread_id and the checkpoint keys from
 * configurable and omits recursion_limit, tags and metadata unless the caller set them; JavaScript always sends tags,
 * metadata and recursion_limit 25, copies thread_id and the checkpoint keys into metadata, and keeps only user keys in configurable.
 */
const STREAM_PARTS = { stream_mode: ["values", "updates"], stream_subgraphs: false, assistant_id: "greet", if_not_exists: "create" };
const CAPTURED_REMOTE_GRAPH_BODIES: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["python default", { input: { x: 0 }, config: { configurable: {} }, ...STREAM_PARTS, stream_resumable: false }],
  ["python nested call", { input: { x: 0 }, config: { recursion_limit: 7, tags: ["a"], metadata: { m: 1 }, configurable: { user_key: "v" } }, ...STREAM_PARTS, stream_resumable: false }],
  ["javascript default", { input: { x: 0 }, config: { tags: [], metadata: {}, configurable: {}, recursion_limit: 25 }, ...STREAM_PARTS }],
  ["javascript with thread", { input: { x: 0 }, config: { tags: [], metadata: { thread_id: "t-1" }, configurable: {}, recursion_limit: 25 }, ...STREAM_PARTS }],
  ["javascript nested call", { input: { x: 0 }, config: { tags: ["a"], metadata: { m: 1, thread_id: "t-1", checkpoint_id: "c1", checkpoint_ns: "sub:1" }, configurable: { user_key: "v" }, recursion_limit: 7 }, ...STREAM_PARTS }]
];

/** The `command` a real RemoteGraph sends for Command(resume=...), Command(update=...), Command(goto=...): Python adds `goto: []`, JavaScript adds `lg_name`. */
const CAPTURED_COMMAND_BODIES: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, unknown>]> = [
  ["python resume", { assistant_id: "ask", command: { resume: "yes", goto: [] }, config: { configurable: {} }, stream_mode: ["values", "updates"], stream_subgraphs: false, stream_resumable: false, if_not_exists: "create" }, { resume: "yes" }],
  ["python update", { assistant_id: "ask", command: { update: { a: 1 }, goto: [] }, config: { configurable: {} }, stream_mode: ["values", "updates"], stream_subgraphs: false, stream_resumable: false, if_not_exists: "create" }, { update: { a: 1 } }],
  ["python goto", { assistant_id: "ask", command: { goto: "n" }, config: { configurable: {} }, stream_mode: ["values", "updates"], stream_subgraphs: false, stream_resumable: false, if_not_exists: "create" }, { goto: "n" }],
  ["javascript resume", { assistant_id: "ask", command: { lg_name: "Command", resume: "yes", goto: [] }, config: { tags: [], metadata: { thread_id: "t-1" }, configurable: {}, recursion_limit: 25 }, stream_mode: ["values", "updates"], stream_subgraphs: false, if_not_exists: "create" }, { resume: "yes" }],
  ["javascript update", { assistant_id: "ask", command: { lg_name: "Command", update: { a: 1 }, goto: [] }, config: { tags: [], metadata: { thread_id: "t-1" }, configurable: {}, recursion_limit: 25 }, stream_mode: ["values", "updates"], stream_subgraphs: false, if_not_exists: "create" }, { update: { a: 1 } }],
  ["javascript goto", { assistant_id: "ask", command: { lg_name: "Command", goto: ["n"], update: undefined }, config: { tags: [], metadata: { thread_id: "t-1" }, configurable: {}, recursion_limit: 25 }, stream_mode: ["values", "updates"], stream_subgraphs: false, if_not_exists: "create" }, { goto: ["n"] }]
];

/** A scripted Studio upstream: entries `graph` (LangGraph bridge), `other` (another bridge), `greet` (workflow); presets `p-graph`, `p-greet`. */
async function scriptedStudio(refuse: (method: string, path: string) => boolean = () => false) {
  const forwarded: Array<{ path: string; body: unknown }> = [];
  const at = "2026-01-01T00:00:00.000Z";
  const entries: Record<string, unknown> = {
    graph: { id: "graph", kind: "bridge", framework: "langgraph", label: "Graph" },
    other: { id: "other", kind: "bridge", framework: "openai-agents", label: "Other" },
    greet: { id: "greet", kind: "workflow", label: "Greet" }
  };
  const presets: Record<string, unknown> = {
    "p-graph": { id: "p-graph", entryId: "graph", name: "P", description: null, activeVersion: 1, createdAt: at, updatedAt: at },
    "p-greet": { id: "p-greet", entryId: "greet", name: "Q", description: null, activeVersion: 1, createdAt: at, updatedAt: at }
  };
  const upstream = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const entry = /^\/studio\/v1\/entries\/([^/?]+)$/.exec(url), preset = /^\/studio\/v1\/presets\/([^/?]+)$/.exec(url);
      if (req.method === "GET" && entry !== null) { const value = entries[decodeURIComponent(entry[1]!)]; json(value === undefined ? 404 : 200, value ?? {}); return; }
      if (req.method === "GET" && preset !== null) { const value = presets[decodeURIComponent(preset[1]!)]; json(value === undefined ? 404 : 200, value ?? {}); return; }
      const run = /^\/studio\/v1\/threads\/([^/?]+)\/runs$/.exec(url);
      if (req.method === "POST" && run !== null) {
        const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as { entry: string };
        forwarded.push({ path: url, body });
        json(202, { id: "r-1", threadId: decodeURIComponent(run[1]!), entryId: body.entry, status: "queued", createdAt: at, updatedAt: at });
        return;
      }
      json(404, {});
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
  const port = (upstream.address() as AddressInfo).port;
  // The front as front-server.ts drives it: admit, then hand the request to the mount (every per-id read is allowed here).
  const front = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://front");
      const match = matchLangGraphRoute(req.method ?? "GET", url.pathname)!;
      const admitted = await langgraphAdmission(req, match, url.searchParams, async () => {
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(chunk as Buffer);
        return Buffer.concat(parts);
      });
      const sendJson = (status: number, value: unknown, _head?: boolean, headers: Record<string, string> = {}) => {
        res.writeHead(status, { ...headers, "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if ("refused" in admitted) { sendJson(admitted.refused, langgraphDetail(admitted.refused)); return; }
      LANGGRAPH_ADMISSIONS.set(req, admitted);
      await langgraphMount.handle({
        req, res, method: req.method ?? "GET", pathname: url.pathname, studioPage: false, cors: {}, tokenAccepted: true,
        upstream: { host: "127.0.0.1", port, token: "inner-token" }, authorize: async (method: string, route: string) => refuse(method, route) ? 403 : undefined, authorizeAction: async () => undefined,
        draining: () => false, health: () => ({ status: 200, body: {} as never }), sendJson, sendError: (status) => sendJson(status, {})
      });
    })();
  });
  await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => front.close(resolve)));
  const callRaw = async (text: string) => {
    const response = await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/threads/t-1/runs`, {
      method: "POST", headers: { "content-type": "application/json" }, body: text, signal: AbortSignal.timeout(10_000)
    });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  };
  const call = (body: unknown) => callRaw(JSON.stringify(body));
  return { forwarded, call, callRaw };
}


describe("config in the translation table", () => {
  it("translates what an unmodified Python and JS RemoteGraph send", () => {
    expect(fromLangGraphRunBody({ assistant_id: "greet", input: { q: 1 }, config: REMOTE_GRAPH_CONFIG }, false, "t-1"))
      .toEqual({ assistantId: "greet", recursionLimit: 25, body: { input: { q: 1 } } });
    expect(fromLangGraphRunBody({ assistant_id: "greet", config: PY_DEFAULT_CONFIG }, true, "t-1"))
      .toEqual({ assistantId: "greet", recursionLimit: 25, body: { input: null }, query: "streamMode=values&subgraphs=false" });
    expect(fromLangGraphRunBody({ assistant_id: "greet", config: { tags: [], metadata: {} } }, false, "t-1")).toEqual({ assistantId: "greet", body: { input: null } });
  });

  it("keeps a fixed 422 for every other key, wrong type and foreign echo", () => {
    for (const config of [
      { recursion_limit: 0 }, { recursion_limit: 1.5 }, { recursion_limit: true }, { recursion_limit: "5" }, { recursion_limit: 2147483648 },
      { tags: "x" }, { tags: [1] }, { metadata: [] }, { metadata: "x" }, { run_name: 1 }, { run_id: "r" }, { max_concurrency: 2 }, { callbacks: [] }, { unknown: 1 },
      { configurable: { thread_id: "other" } }, { configurable: { thread_id: 7 } }, { configurable: { checkpoint_id: "c-1" } }, { configurable: [1] }
    ]) {
      expect(() => fromLangGraphRunBody({ assistant_id: "greet", config }, false, "t-1"), JSON.stringify(config)).toThrow(LangGraphRequestError);
    }
  });

  it("accepts a body metadata.recursionLimit equal to config.recursion_limit", () => {
    // The translation is pure: it cannot know the entry kind, so the mount decides the differing case (see the mount tests).
    expect(fromLangGraphRunBody({ assistant_id: "greet", config: { recursion_limit: 5 }, metadata: { recursionLimit: 5 } }, false, "t-1"))
      .toEqual({ assistantId: "greet", recursionLimit: 5, body: { input: null, metadata: { recursionLimit: 5 } } });
  });

  it("carries the rest of config beside a command, and still refuses what it cannot carry", () => {
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { resume: 1 }, config: PY_DEFAULT_CONFIG }, false, "t-1"))
      .toMatchObject({ assistantId: "ask", command: { resume: 1 } });
    expect(() => fromLangGraphRunBody({ assistant_id: "ask", command: { resume: 1 }, config: { configurable: { a: 1 } } }, false, "t-1")).toThrow(LangGraphRequestError);
  });

  it("says on /info that run_recursion_limit is carried", () => {
    expect(LANGGRAPH_INFO.flags).toMatchObject({ run_recursion_limit: true, run_command: true });
  });
});

describe("durability in the translation table", () => {
  it("carries each LangGraph durability to Studio under its own name, on every run form", () => {
    for (const stateless of [false, true]) {
      for (const durability of ["sync", "exit", "async"]) {
        expect(fromLangGraphRunBody({ assistant_id: "greet", durability }, stateless).body.durability, `${durability} stateless=${stateless}`).toBe(durability);
      }
    }
    expect(fromLangGraphCronCreate({ assistant_id: "greet", schedule: "@daily", durability: "async" }, false).body.durability).toBe("async");
    expect(fromLangGraphCronCreate({ assistant_id: "greet", schedule: "@daily", durability: "exit" }, false).body.durability).toBe("exit");
  });

  it("refuses an unknown durability with the same 422 as before", () => {
    expect(() => fromLangGraphRunBody({ assistant_id: "greet", durability: "sometimes" }, false)).toThrow(LangGraphRequestError);
    expect(() => fromLangGraphCronCreate({ assistant_id: "greet", schedule: "@daily", durability: "sometimes" }, false)).toThrow(LangGraphRequestError);
  });

  it("says on /info that durability async is carried", () => {
    expect(LANGGRAPH_INFO.flags).toMatchObject({ run_durability_async: true });
  });
});

describe("durability through the mount", () => {
  it("forwards durability async, sync and exit to Studio unchanged", async () => {
    const studio = await scriptedStudio();
    for (const durability of ["async", "sync", "exit"]) expect((await studio.call({ assistant_id: "graph", durability })).status, durability).toBe(200);
    expect((await studio.call({ assistant_id: "greet", durability: "async" })).status).toBe(200);
    expect(studio.forwarded.map(entry => (entry.body as { durability?: string }).durability)).toEqual(["async", "sync", "exit", "async"]);
    expect((await studio.call({ assistant_id: "graph", durability: "sometimes" })).status).toBe(422);
    expect(studio.forwarded).toHaveLength(4);
  });
});

describe("config through the mount", () => {
  it("answers 200 for exactly the config RemoteGraph sends, on a bridge, a workflow and a preset assistant", async () => {
    const studio = await scriptedStudio();
    for (const assistant of ["graph", "other", "greet", "p-graph", "p-greet"]) {
      expect((await studio.call({ assistant_id: assistant, input: {}, config: REMOTE_GRAPH_CONFIG })).status, assistant).toBe(200);
      expect((await studio.call({ assistant_id: assistant, config: PY_DEFAULT_CONFIG })).status, assistant).toBe(200);
    }
  });

  it("forwards metadata.recursionLimit only to a LangGraph bridge entry, and never config.metadata", async () => {
    const studio = await scriptedStudio();
    await studio.call({ assistant_id: "graph", config: REMOTE_GRAPH_CONFIG });
    await studio.call({ assistant_id: "p-graph", config: { recursion_limit: 7 } });
    await studio.call({ assistant_id: "greet", config: REMOTE_GRAPH_CONFIG });
    await studio.call({ assistant_id: "other", config: REMOTE_GRAPH_CONFIG });
    await studio.call({ assistant_id: "p-greet", config: { recursion_limit: 7 } });
    const sent = studio.forwarded.map(entry => entry.body as { metadata?: Record<string, unknown> });
    expect(sent[0]!.metadata).toEqual({ recursionLimit: 25 });
    expect(sent[1]!.metadata).toEqual({ recursionLimit: 7 });
    for (const other of sent.slice(2)) expect(other.metadata ?? {}).toEqual({});
  });

  it("refuses a bad recursion_limit with 422 and forwards nothing", async () => {
    const studio = await scriptedStudio();
    for (const value of [0, 1.5, true, 2147483648]) {
      expect(await studio.call({ assistant_id: "graph", config: { recursion_limit: value } }), String(value)).toEqual({ status: 422, json: { detail: "Unprocessable Entity" } });
    }
    expect(await studio.call({ assistant_id: "graph", config: { recursion_limit: 5 }, metadata: { recursionLimit: 6 } })).toEqual({ status: 422, json: { detail: "Unprocessable Entity" } });
    expect(studio.forwarded).toEqual([]);
  });

  it("answers 422 (as a missing assistant) for a preset run whose entry read the policy refuses, and never forwards without the check", async () => {
    const studio = await scriptedStudio((method, route) => method === "GET" && route === "/studio/v1/entries/graph");
    expect((await studio.call({ assistant_id: "p-graph", config: { recursion_limit: 7 } })).status).toBe(422);
    expect(studio.forwarded).toEqual([]);
  });
});

describe("bodies captured from the real RemoteGraph SDKs", () => {
  it("translates every captured body on /runs, /runs/wait and /runs/stream", () => {
    for (const [name, body] of CAPTURED_REMOTE_GRAPH_BODIES) {
      for (const stream of [false, true]) expect(() => fromLangGraphRunBody(body, stream, "t-1"), `${name} stream=${String(stream)}`).not.toThrow();
    }
  });

  it("answers 200 on a workflow and a preset for every captured body without a user key, and 422 only for a user key on a non-bridge entry", async () => {
    const studio = await scriptedStudio();
    for (const [name, body] of CAPTURED_REMOTE_GRAPH_BODIES) {
      const config = body.config as { configurable?: Record<string, unknown> };
      const userKey = Object.keys(config.configurable ?? {}).length > 0;
      for (const assistant of ["greet", "p-greet", "graph", "p-graph"]) {
        const bridge = assistant === "graph" || assistant === "p-graph";
        const status = (await studio.call({ ...body, assistant_id: assistant })).status;
        expect(status, `${name} -> ${assistant}`).toBe(userKey && !bridge ? 422 : 200);
      }
    }
  });
});

describe("commands captured from the real RemoteGraph SDKs", () => {
  it("translates the command a real RemoteGraph sends for resume, update and goto, on every stream form", () => {
    for (const [name, body, command] of CAPTURED_COMMAND_BODIES) {
      for (const stream of [false, true]) {
        expect(fromLangGraphRunBody(body, stream, "t-1"), `${name} stream=${String(stream)}`).toMatchObject({ assistantId: "ask", command });
      }
    }
  });

  it("treats an empty goto list like an empty update or graph: no command content", () => {
    expect(fromLangGraphRunBody({ assistant_id: "greet", command: { goto: [] } }, false, "t-1")).toEqual({ assistantId: "greet", body: { input: null } });
    expect(fromLangGraphRunBody({ assistant_id: "greet", command: { update: {}, graph: null, goto: [] } }, false, "t-1")).toEqual({ assistantId: "greet", body: { input: null } });
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { resume: 1, goto: [] } }, false, "t-1")).toMatchObject({ command: { resume: 1 } });
  });

  it("keeps refusing a lg_name that is not Command, a goto list with a non-string and a resume that is only null", () => {
    for (const command of [{ lg_name: "Send", resume: 1 }, { lg_name: 1, resume: 1 }, { resume: 1, goto: [1] }, { resume: 1, goto: [""] }, { resume: null }]) {
      expect(() => fromLangGraphRunBody({ assistant_id: "ask", command }, false, "t-1"), JSON.stringify(command)).toThrow(LangGraphRequestError);
    }
    // A null resume beside real content is LangGraph's own "no resume": the content still counts.
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { resume: null, update: { a: 1 } } }, false, "t-1")).toMatchObject({ command: { update: { a: 1 } } });
  });
});

describe("configurable keys that name a prototype", () => {
  const RAW = '{"assistant_id":"ASSISTANT","config":{"configurable":{"__proto__":{"k":1}}}}';
  it("refuses a __proto__ key in configurable with the fixed 422 on a bridge, a non-bridge entry and a preset, and forwards nothing", async () => {
    const studio = await scriptedStudio();
    for (const assistant of ["graph", "other", "greet", "p-greet"]) {
      expect(await studio.callRaw(RAW.replace("ASSISTANT", assistant)), assistant).toEqual({ status: 422, json: { detail: "Unprocessable Entity" } });
    }
    expect(await studio.callRaw('{"assistant_id":"graph","config":{"configurable":{"__proto__":{"k":1},"other":2}}}')).toEqual({ status: 422, json: { detail: "Unprocessable Entity" } });
    expect(studio.forwarded).toEqual([]);
  });

  it("refuses it beside a command, and still carries constructor and prototype as ordinary keys", () => {
    const parsed = JSON.parse('{"assistant_id":"ask","command":{"resume":1},"config":{"configurable":{"__proto__":{"k":1}}}}');
    expect(() => fromLangGraphRunBody(parsed, false, "t-1")).toThrow(LangGraphRequestError);
    const carried = fromLangGraphRunBody(JSON.parse('{"assistant_id":"ask","config":{"configurable":{"constructor":1,"prototype":2}}}'), false, "t-1");
    expect(carried).toMatchObject({ settings: true });
    expect(Object.keys((carried.body.metadata as { configurable: object }).configurable)).toEqual(["constructor", "prototype"]);
  });
});

describe("an assistant whose entry is missing or denied", () => {
  it("WIRE-UNKNOWN-ASSISTANT-HIDDEN-EQUALS-MISSING (a): answers the same 422 body for a missing assistant and a preset whose entry read is denied", async () => {
    const missing = await scriptedStudio();
    const denied = await scriptedStudio((method, route) => method === "GET" && route === "/studio/v1/entries/graph");
    const a = await denied.call({ assistant_id: "p-graph", config: { recursion_limit: 7 } });
    const b = await missing.call({ assistant_id: "nope", config: { recursion_limit: 7 } });
    expect(a).toEqual(b);
    expect(a).toEqual({ status: 422, json: { detail: "Invalid assistant: must be a valid assistant UUID or a registered graph" } });
  });
});

describe("config under project authorization", () => {
  it("refuses a full RemoteGraph config exactly as the Studio route refuses the run (403), on /runs, /runs/wait and /runs/stream", { timeout: 90_000 }, async () => {
    const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
    await mkdir(SCRATCH, { recursive: true });
    const dir = await mkdtemp(path.join(SCRATCH, "langgraph-wire-config-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), `export const auth = { authenticate: ({ headers }) => headers['x-api-key'] === 'alice-key' ? { kind: 'user', id: 'alice' } : undefined,
      auth: { 'threads:create_run': () => ({ allow: false, status: 403, reason: 'denied' }), '*': () => ({ allow: true }) } };`);
    const server = await startAgentServer({ projectPath: dir, port: 0, token: "synthetic-langgraph-config-token-0000000000000", storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
    cleanups.push(() => server.close());
    for (const route of ["runs", "runs/wait", "runs/stream"]) {
      const response = await fetch(`${server.url}/threads/t-1/${route}`, { method: "POST", headers: { "x-api-key": "alice-key", "content-type": "application/json" },
        body: JSON.stringify({ assistant_id: "greet", input: { name: "A" }, config: REMOTE_GRAPH_CONFIG }), signal: AbortSignal.timeout(20_000) });
      expect({ route, status: response.status, json: await response.json() }, route).toEqual({ route, status: 403, json: { detail: "Forbidden" } });
    }
  });
});
