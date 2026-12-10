// The LangGraph-wire mount (gwcv2 S1): raw HTTP shaped as langgraph_sdk 0.4.14 / @langchain/langgraph-sdk send it, against a
// real startAgentServer on the serve fixture (deterministic function models, real SQLite, real front admission).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findOperation } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import {
  LANGGRAPH_ROUTES, langgraphRunStatus, langgraphThreadStatus, matchLangGraphRoute, fromLangGraphRunBody, fromLangGraphThreadCreate,
  toLangGraphAssistant, toLangGraphRun, toLangGraphCreatedRun, langgraphRunLocation, toLangGraphThread, LangGraphRequestError, fromLangGraphJoinStream, fromLangGraphThreadUpdate, toLangGraphFrame, createLangGraphFrameTranslator, langgraphStreamQuery,
  fromLangGraphThreadCount, fromLangGraphThreadPrune, fromLangGraphRunList, fromLangGraphHistory, fromLangGraphThreadSearch, fromLangGraphExtractPath, langgraphRunListPostFilter, langgraphThreadSearchPostFilter, LANGGRAPH_COMMAND_OPERATIONS
} from "./mounts/langgraph/translate.js";
import { forwardRequest } from "./proxy.js";
import { startFrontServer } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const ORIGIN = "https://ui.example";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(extra: { auth?: string; middleware?: string; dir?: string; streaming?: boolean } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = extra.dir ?? await mkdtemp(path.join(SCRATCH, "langgraph-wire-"));
  if (extra.dir === undefined) {
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await cp(FIXTURE, dir, { recursive: true });
  }
  if (extra.auth !== undefined) {
    const manifest = { entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
    ], auth: { path: "./auth.mjs:auth" } };
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify(manifest));
    await writeFile(path.join(dir, "auth.mjs"), extra.auth);
  }
  if (extra.streaming === true) {
    await writeFile(path.join(dir, "entries", "streamer.ts"), `import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
const model = scriptedModel({ id: "serve-fixture-streamer", stream: true, turns: ["Hello there, streamed in pieces", "Hello there, streamed in pieces"] });
export const streamer = agent({ id: "streamer", name: "Streamer", model: "serve-fixture-streamer", instructions: "Say hello.", memory: false });
export const workflow = defineWorkflow({ id: "streamer", name: "Streamer", steps: [inputStep("input"), agentStep("streamer", streamer), outputStep("final")] });
export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
`);
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "streamer", kind: "workflow", module: "./entries/streamer.ts", export: "workflow" }] }));
  }
  if (extra.middleware !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
      http: { middleware: [{ module: "./mw.mjs", export: "deny" }] } }));
    await writeFile(path.join(dir, "mw.mjs"), extra.middleware);
  }
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), allowOrigins: [ORIGIN],
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { "x-api-key": TOKEN }) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, json };
  };
  return { server, call, dir };
}

/** SSE frames of a finished stream, in order. */
function frames(text: string): Array<{ event: string; data: unknown; id?: string }> {
  return text.split("\n\n").filter(block => block.trim() !== "" && !block.startsWith(":")).map(block => {
    const lines = block.split("\n");
    const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    const id = field("id");
    return { event: field("event") ?? "message", data: JSON.parse(field("data") ?? "null"), ...(id === undefined ? {} : { id }) };
  });
}

describe("translation tables", () => {
  it("maps every Studio run status to a LangGraph run status", () => {
    expect(langgraphRunStatus({ status: "queued" })).toBe("pending");
    expect(langgraphRunStatus({ status: "running" })).toBe("running");
    expect(langgraphRunStatus({ status: "succeeded" })).toBe("success");
    expect(langgraphRunStatus({ status: "failed" })).toBe("error");
    expect(langgraphRunStatus({ status: "cancelled" })).toBe("interrupted");
    expect(langgraphRunStatus({ status: "cancelled", policy: { cancellationReason: "interrupted" } })).toBe("interrupted");
    expect(langgraphRunStatus({ status: "cancelled", policy: { cancellationReason: "studio_restart_queued" } })).toBe("error");
    expect(langgraphRunStatus({ status: "cancelled", policy: { cancellationReason: "studio_restart_before_start" } })).toBe("error");
    expect(langgraphRunStatus({ status: "waiting" })).toBe("interrupted");
    expect(langgraphRunStatus({ status: "paused" })).toBe("interrupted");
    expect(langgraphRunStatus({ status: "interrupted" })).toBe("error");
  });

  it("maps every Studio thread status to a LangGraph thread status", () => {
    expect(["idle", "busy", "waiting", "paused", "interrupted", "error"].map(status => langgraphThreadStatus(status as never)))
      .toEqual(["idle", "busy", "interrupted", "interrupted", "error", "error"]);
  });

  it("maps the run body field by field and refuses what slice 1 does not carry", () => {
    expect(fromLangGraphRunBody({
      assistant_id: "greet", input: { name: "Ada" }, metadata: { m: 1 }, multitask_strategy: "enqueue", if_not_exists: "create",
      interrupt_before: ["a"], interrupt_after: ["b"], webhook: "https://hook.example/x", on_disconnect: "continue", after_seconds: 2,
      durability: "exit", stream_mode: ["values", "messages-tuple"], stream_subgraphs: true, stream_resumable: true, config: {}, checkpoint_during: null
    }, true)).toEqual({
      assistantId: "greet",
      body: { input: { name: "Ada" }, metadata: { m: 1 }, multitaskStrategy: "enqueue", ifNotExists: "create",
        breakpoints: { before: ["a"], after: ["b"] }, webhook: "https://hook.example/x", onDisconnect: "continue", afterSeconds: 2, durability: "exit" },
      query: "streamMode=values%2Cmessages-tuple&subgraphs=true"
    });
    expect(fromLangGraphRunBody({ assistant_id: "greet" }, true)).toEqual({ assistantId: "greet", body: { input: null }, query: "streamMode=values&subgraphs=false" });
    for (const bad of [{}, { assistant_id: 1 }, { assistant_id: "greet", command: { graph: "PARENT", resume: 1 } }, { assistant_id: "greet", config: { max_concurrency: 5 } },
      { assistant_id: "greet", context: [1] }, { assistant_id: "greet", interrupt_before: "*" }, { assistant_id: "greet", stream_mode: "nope" },
      { assistant_id: "greet", unknown_field: 1 }, [], null]) {
      expect(() => fromLangGraphRunBody(bad, true), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
  });

  it("maps a run body's command (resume, update, goto) and refuses the forms and fields it cannot carry", () => {
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { resume: { a: 1 }, update: { note: "x" }, goto: ["side"] }, stream_mode: "updates" }, true)).toEqual({
      assistantId: "ask", body: { input: null }, command: { resume: { a: 1 }, update: { note: "x" }, goto: ["side"] }, query: "streamMode=updates&subgraphs=false"
    });
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { goto: "side", update: null, resume: null }, input: null, on_disconnect: "continue" }, false))
      .toEqual({ assistantId: "ask", body: { input: null }, command: { goto: "side" } });
    // An empty command is no command: an ordinary run start.
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: {} }, false)).toEqual({ assistantId: "ask", body: { input: null } });
    // An empty goto list names no node, as an empty update names no channel: Python's RemoteGraph sends `goto: []` beside every command.
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { goto: [] } }, false)).toEqual({ assistantId: "ask", body: { input: null } });
    // A Send goto and an update as pairs are mapped as a named goto and an object update are: the same request shape, carried as written.
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { goto: { node: "side", input: {} } } }, false)).toEqual({ assistantId: "ask", body: { input: null }, command: { goto: { node: "side", input: {} } } });
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { goto: [{ node: "side", input: {} }] } }, false)).toEqual({ assistantId: "ask", body: { input: null }, command: { goto: [{ node: "side", input: {} }] } });
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { update: [["note", "x"]] } }, false)).toEqual({ assistantId: "ask", body: { input: null }, command: { update: [["note", "x"]] } });
    for (const command of [{ goto: "" }, { graph: "PARENT", resume: 1 }, { resume: 1, other: 2 }, "resume", [1]]) {
      expect(() => fromLangGraphRunBody({ assistant_id: "ask", command }, false), JSON.stringify(command)).toThrow(LangGraphRequestError);
    }
    // RemoteGraph sends `if_not_exists: "create"` with every run, a resume included; a missing thread has no waiting run and is a conflict later.
    expect(fromLangGraphRunBody({ assistant_id: "ask", command: { resume: 1 }, if_not_exists: "create" }, false)).toMatchObject({ command: { resume: 1 } });
    for (const extra of [{ input: { a: 1 } }, { metadata: { m: 1 } }, { multitask_strategy: "enqueue" }, { interrupt_after: ["x"] }, { webhook: "https://hook.example/x" },
      { on_disconnect: "cancel" }, { after_seconds: 1 }, { durability: "exit" }, { if_not_exists: "bogus" }]) {
      expect(() => fromLangGraphRunBody({ assistant_id: "ask", command: { resume: 1 }, ...extra }, false), JSON.stringify(extra)).toThrow(LangGraphRequestError);
    }
  });

  it("maps thread creation", () => {
    expect(fromLangGraphThreadCreate({ thread_id: "t-1", metadata: { a: 1 }, if_exists: "do_nothing", graph_id: "greet", ttl: { strategy: "delete", ttl: 5 } }))
      .toEqual({ threadId: "t-1", metadata: { a: 1 }, ifExists: "do_nothing", entryId: "greet", ttl: { strategy: "delete", ttlMinutes: 5 } });
    expect(fromLangGraphThreadCreate({})).toEqual({});
    expect(() => fromLangGraphThreadCreate({ supersteps: [{}] })).toThrow(LangGraphRequestError);
    // TRANSLATE-THREAD-CREATE-SUPERSTEPS-ACCEPTED: a valid shape is no longer refused; the create body is unchanged and the supersteps ride beside it.
    const steps = [{ updates: [{ values: { a: 1 }, as_node: "greeter" }] }];
    expect(() => fromLangGraphThreadCreate({ thread_id: "t-1", supersteps: steps })).not.toThrow();
    expect(fromLangGraphThreadCreate({ thread_id: "t-1", supersteps: steps })).toEqual({ threadId: "t-1" });
  });

  it("builds thread, run and assistant objects without inventing fields", () => {
    const at = "2026-01-01T00:00:00.000Z";
    expect(toLangGraphThread({ id: "t", metadata: { a: 1 }, status: "waiting", createdAt: at, updatedAt: at } as never))
      .toEqual({ thread_id: "t", created_at: at, updated_at: at, metadata: { a: 1 }, status: "interrupted" });
    expect(toLangGraphRun({ id: "r", threadId: "t", entryId: "greet", status: "succeeded", createdAt: at, updatedAt: at, metadata: { k: 1 },
      policy: { multitaskStrategy: "reject" } } as never)).toEqual({
      run_id: "r", thread_id: "t", assistant_id: "greet", status: "success", metadata: { k: 1 }, created_at: at, updated_at: at, multitask_strategy: "reject"
    });
    expect(toLangGraphRun({ id: "r", threadId: "t", entryId: "greet", status: "queued", createdAt: at, updatedAt: at, preset: { id: "p", name: "P", version: 2 } } as never))
      .toEqual({ run_id: "r", thread_id: "t", assistant_id: "p", status: "pending", created_at: at, updated_at: at });
    expect(toLangGraphAssistant({ entry: { id: "greet", label: "Greet" } as never }))
      .toEqual({ assistant_id: "greet", graph_id: "greet", name: "Greet", config: { configurable: {} }, context: {}, metadata: {}, version: 1 });
    expect(toLangGraphAssistant({ entry: { id: "greet", label: "Greet" } as never, preset: {
      id: "p", entryId: "greet", name: "Fast", description: "d", activeVersion: 3, createdAt: at, updatedAt: at
    } as never })).toEqual({
      assistant_id: "p", graph_id: "greet", name: "Fast", description: "d", config: { configurable: {} }, context: {}, metadata: {}, version: 3, created_at: at, updated_at: at
    });
  });

  it("is an exact allowlist whose every route maps to an existing SERVE_ACTION_TABLE operation (drift)", () => {
    expect(LANGGRAPH_ROUTES.length).toBe(55);
    // The cron and store routes are served by the front's own mounts and checked in langgraph-wire-s4a.test.ts.
    for (const route of LANGGRAPH_ROUTES.filter(route => route.delegate === undefined)) {
      expect(serveActionOf(route.operationId), route.operationId).toBeDefined();
      const sample = route.studioPath.replace(/\{[^}]+\}/g, "x");
      expect(findOperation(route.studioMethod.toLowerCase(), sample)?.operationId, route.pattern).toBe(route.operationId);
      expect(matchLangGraphRoute(route.method, route.pattern.replace(/\{[^}]+\}/g, "x"))?.route).toBe(route);
    }
    // A run start with a command reads, authorizes and calls these Studio operations, each as its own decision.
    expect(LANGGRAPH_COMMAND_OPERATIONS.map(op => op.operationId)).toEqual(["listThreadRuns", "resumeRun", "updateThreadState", "joinRun", "streamRun"]);
    for (const op of LANGGRAPH_COMMAND_OPERATIONS) {
      expect(serveActionOf(op.operationId), op.operationId).toBeDefined();
      expect(findOperation(op.method.toLowerCase(), op.path.replace(/\{[^}]+\}/g, "x"))?.operationId, op.path).toBe(op.operationId);
    }
    expect(matchLangGraphRoute("GET", "/threads/x/nope")).toBeUndefined();
    expect(matchLangGraphRoute("PUT", "/threads/x")).toBeUndefined();
    expect(matchLangGraphRoute("GET", "/health")).toBeUndefined();
  });
});

describe("SDK defaults and frames", () => {
  it("accepts the join-stream query both SDKs send by default", () => {
    expect(fromLangGraphJoinStream(new URLSearchParams("cancel_on_disconnect=false&stream_mode="))).toBe("streamMode=values&subgraphs=false");
    expect(fromLangGraphJoinStream(new URLSearchParams("cancel_on_disconnect=0&stream_mode=updates"))).toBe("streamMode=updates&subgraphs=false");
    expect(() => fromLangGraphJoinStream(new URLSearchParams("cancel_on_disconnect=true"))).toThrow(LangGraphRequestError);
    expect(fromLangGraphThreadUpdate({ metadata: { a: 1 }, ttl: { strategy: "delete", ttl: 3 } })).toEqual({ metadata: { a: 1 }, merge: true, ttl: { strategy: "delete", ttlMinutes: 3 } });
  });

  it("reads LangGraph messages-tuple from Studio's messages-tuple mode and names its frames messages", () => {
    expect(langgraphStreamQuery(["messages-tuple"], undefined)).toBe("streamMode=messages-tuple&subgraphs=false");
    const pair = [{ type: "AIMessageChunk", content: "Hi", id: "c1" }, { langgraph_node: "writer" }];
    expect(toLangGraphFrame("messages-tuple", JSON.stringify({ mode: "messages-tuple", ns: [], data: pair }), "5"))
      .toBe(`id: 5\nevent: messages\ndata: ${JSON.stringify(pair)}\n\n`);
  });
  it("drops nothing else: updates keep their name and ns, a failed stream ends with a fixed error", () => {
    expect(toLangGraphFrame("updates", JSON.stringify({ mode: "updates", ns: ["sub", "deep"], data: { n: 1 } }), undefined)).toBe(`event: updates|sub|deep\ndata: {"n":1}\n\n`);
    const failed = toLangGraphFrame("studio.error", JSON.stringify({ kind: "studio.error", runId: "r", error: "PRIVATE upstream text" }), undefined);
    expect(failed).toContain("event: error");
    expect(failed).not.toContain("event: end");
    expect(failed).not.toContain("PRIVATE");
    expect(toLangGraphFrame("studio.end", JSON.stringify({ status: "failed" }), undefined)).toBe(`event: error\ndata: {"error":"RunError","message":"The run failed."}\n\n`);
  });

  describe("stream_mode messages (SE-2)", () => {
    const piece = (data: object, ns: string[] = []) => JSON.stringify({ mode: "messages", ns, data });
    const parse = (text: string) => frames(text);
    it("sends metadata once per id, then the accumulated content as messages/partial, the SSE id on partials only", () => {
      const translate = createLangGraphFrameTranslator();
      const first = translate("messages", piece({ nodeId: "writer", text: "Hi", model: "m", turn: 0, callId: "c1" }), "4");
      expect(first).toBe(`event: messages/metadata\ndata: ${JSON.stringify({ c1: { metadata: { langgraph_node: "writer", ls_model_name: "m", langgraph_step: 0 } } })}\n\n`
        + `id: 4\nevent: messages/partial\ndata: ${JSON.stringify([{ type: "ai", content: "Hi", id: "c1" }])}\n\n`);
      const second = translate("messages", piece({ nodeId: "writer", text: " there", model: "m", turn: 0, callId: "c1" }), "5");
      expect(second).toBe(`id: 5\nevent: messages/partial\ndata: ${JSON.stringify([{ type: "ai", content: "Hi there", id: "c1" }])}\n\n`);
    });
    it("accumulates interleaved ids separately with one metadata frame each", () => {
      const translate = createLangGraphFrameTranslator();
      const out = [
        translate("messages", piece({ nodeId: "a", text: "x", callId: "c1" }), "1"), translate("messages", piece({ nodeId: "b", text: "y", callId: "c2" }), "2"),
        translate("messages", piece({ nodeId: "a", text: "z", callId: "c1" }), "3")
      ].map(parse);
      expect(out[0]!.map(f => f.event)).toEqual(["messages/metadata", "messages/partial"]);
      expect(out[1]!.map(f => f.event)).toEqual(["messages/metadata", "messages/partial"]);
      expect(out[2]!.map(f => f.event)).toEqual(["messages/partial"]);
      expect(out[2]![0]!.data).toEqual([{ type: "ai", content: "xz", id: "c1" }]);
      expect(out[1]![1]!.data).toEqual([{ type: "ai", content: "y", id: "c2" }]);
    });
    it("falls back to the omega node/turn id when there is no call id", () => {
      const out = parse(createLangGraphFrameTranslator()("messages", piece({ nodeId: "writer", text: "t", turn: 2 }), undefined));
      expect(out[0]!.data).toEqual({ "omega-writer-2": { metadata: { langgraph_node: "writer", langgraph_step: 2 } } });
      expect((out[1]!.data as any[])[0].id).toBe("omega-writer-2");
    });
    it("bridge: a whole message is messages/complete, a chunk type is messages/partial with its response_metadata and tool-call fields", () => {
      const translate = createLangGraphFrameTranslator();
      const whole = parse(translate("messages", piece({ nodeId: "n", text: "done", message: { id: "m1", type: "ai", content: "ignored" }, metadata: { langgraph_node: "n", extra: 1 } }), "7"));
      expect(whole.map(f => f.event)).toEqual(["messages/metadata", "messages/complete"]);
      expect(whole[0]!.data).toEqual({ m1: { metadata: { langgraph_node: "n", extra: 1 } } });
      expect(whole[1]).toMatchObject({ id: "7", data: [{ id: "m1", type: "ai", content: "done" }] });
      const chunk = parse(translate("messages", piece({ nodeId: "n", text: "p", message: { id: "m2", type: "AIMessageChunk", tool_call_chunks: [{ name: "f", args: "{}", id: "c", index: 0 }], response_metadata: { r: 1 } } }), "8"));
      expect(chunk[1]!.event).toBe("messages/partial");
      expect(chunk[1]!.data).toEqual([{ type: "AIMessageChunk", content: "p", id: "m2", additional_kwargs: {}, response_metadata: { r: 1 }, usage_metadata: null,
        tool_call_chunks: [{ name: "f", args: "{}", id: "c", index: 0 }], tool_calls: [{ name: "f", args: {}, id: "c", type: "tool_call" }], invalid_tool_calls: [] }]);
    });
    it("a retraction sends nothing and restarts the accumulation", () => {
      const translate = createLangGraphFrameTranslator();
      translate("messages", piece({ nodeId: "a", text: "draft", callId: "c1" }), "1");
      expect(translate("messages", piece({ nodeId: "a", text: null, callId: "c1", retracted: true }), "2")).toBe("");
      const after = parse(translate("messages", piece({ nodeId: "a", text: "Final", callId: "c1" }), "3"));
      expect(after.map(f => f.event)).toEqual(["messages/partial"]);
      expect(after[0]!.data).toEqual([{ type: "ai", content: "Final", id: "c1" }]);
    });
    it("names subgraph frames messages/metadata|ns and messages/partial|ns", () => {
      const out = parse(createLangGraphFrameTranslator()("messages", piece({ nodeId: "a", text: "q", callId: "c1" }, ["sub"]), "1"));
      expect(out.map(f => f.event)).toEqual(["messages/metadata|sub", "messages/partial|sub"]);
    });
    it("leaves messages-tuple, values and studio frames as they were", () => {
      const translate = createLangGraphFrameTranslator();
      const pair = [{ type: "AIMessageChunk", content: "Hi", id: "c1" }, { langgraph_node: "writer" }];
      expect(translate("messages-tuple", JSON.stringify({ mode: "messages-tuple", ns: [], data: pair }), "5")).toBe(`id: 5\nevent: messages\ndata: ${JSON.stringify(pair)}\n\n`);
      expect(translate("values", JSON.stringify({ mode: "values", ns: [], data: { values: { a: 1 } } }), "6")).toBe(`id: 6\nevent: values\ndata: {"a":1}\n\n`);
      expect(translate("studio.end", JSON.stringify({ status: "succeeded" }), undefined)).toBe("");
      expect(toLangGraphFrame("messages", piece({ nodeId: "a", text: "Hi", callId: "c1" }), "4")).toContain("event: messages/partial");
    });
    it("end to end: stream_mode messages has no event: messages, one metadata and partial frames; messages-tuple keeps event: messages", { timeout: 120_000 }, async () => {
      const { call } = await serve({ streaming: true });
      await call("POST", "/threads", { thread_id: "msg" });
      const text = (await call("POST", "/threads/msg/runs/stream", { assistant_id: "streamer", input: { name: "Cy" }, stream_mode: ["messages"] })).text;
      expect(text).not.toMatch(/^event: messages$/m);
      expect(text.match(/^event: messages\/metadata$/gm)).toHaveLength(1);
      const partials = frames(text).filter(frame => frame.event === "messages/partial");
      expect(partials.length).toBeGreaterThanOrEqual(2);
      expect((partials.at(-1)!.data as any[])[0].content).toBe("Hello there, streamed in pieces");
      await call("POST", "/threads", { thread_id: "msg2" });
      const tuple = (await call("POST", "/threads/msg2/runs/stream", { assistant_id: "streamer", input: { name: "Cy" }, stream_mode: ["messages-tuple"] })).text;
      expect(tuple).toMatch(/^event: messages$/m);
    });
  });
});

describe("forwarding", () => {
  it("strips x-api-key from what goes upstream", async () => {
    let seen: IncomingHttpHeaders | undefined;
    const upstream = createServer((req, res) => { seen = req.headers; req.resume(); res.end("{}"); });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
    const front = createServer((req, res) => {
      void forwardRequest(req, res, { upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port }, authorization: "Bearer inner", onUnavailable: () => res.end() });
    });
    await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => front.close(resolve)));
    await (await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/x`, { headers: { "x-api-key": "secret-key", "x-other": "1" } })).text();
    expect(seen?.["x-api-key"]).toBeUndefined();
    expect(seen?.["x-other"]).toBe("1");
    expect(seen?.authorization).toBe("Bearer inner");
  });
});

describe("the mount on a real agent server", () => {
  it("serves the agent-chat-ui minimum: info, assistants, threads, runs, streams", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    expect(await call("GET", "/ok")).toMatchObject({ status: 200, json: { ok: true } });
    expect(await call("GET", "/ok", undefined, {})).toMatchObject({ status: 200, json: { ok: true } });
    expect(await call("GET", "/ok?check_db=1", undefined, {})).toMatchObject({ status: 200, json: { ok: true } });
    expect((await call("GET", "/info", undefined, {})).json.flags).toMatchObject({ assistants: true });
    expect((await call("GET", "/threads/x", undefined, {})).status).toBe(401);
    const info = await call("GET", "/info");
    expect(info.status).toBe(200);
    expect(info.json.flags).toMatchObject({ assistants: true, crons: true, store: true });

    // Assistants: one implicit assistant per entry (assistant_id == graph_id) plus presets.
    const preset = await call("POST", "/studio/v1/entries/greet/presets", { name: "Fast", config: {} }, { authorization: `Bearer ${TOKEN}` });
    expect(preset.status).toBe(201);
    const assistants = await call("POST", "/assistants/search", { metadata: {}, limit: 10, offset: 0 });
    expect(assistants.status).toBe(200);
    expect(assistants.json).toEqual(expect.arrayContaining([
      expect.objectContaining({ assistant_id: "greet", graph_id: "greet" }), expect.objectContaining({ assistant_id: "wait", graph_id: "wait" }),
      expect.objectContaining({ assistant_id: preset.json.id, graph_id: "greet", name: "Fast" })
    ]));
    expect((await call("POST", "/assistants/search", { graph_id: "wait" })).json.map((a: any) => a.assistant_id)).toEqual(["wait"]);
    expect(await call("GET", "/assistants/greet")).toMatchObject({ status: 200, json: { assistant_id: "greet", graph_id: "greet" } });
    expect(await call("GET", `/assistants/${preset.json.id}`)).toMatchObject({ status: 200, json: { assistant_id: preset.json.id, graph_id: "greet" } });
    expect(await call("GET", "/assistants/no-such")).toMatchObject({ status: 404, json: { detail: "Assistant no-such not found" } });

    // Threads.
    const created = await call("POST", "/threads", { metadata: { team: "a" }, thread_id: "lg-thread-1", if_exists: "raise" });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ thread_id: "lg-thread-1", metadata: { team: "a" }, status: "idle" });
    expect(await call("POST", "/threads", { thread_id: "lg-thread-1", if_exists: "do_nothing" })).toMatchObject({ status: 200, json: { thread_id: "lg-thread-1" } });
    expect(await call("POST", "/threads", { thread_id: "lg-thread-1" })).toMatchObject({ status: 409, json: { detail: "Thread already exists." } });
    expect(await call("GET", "/threads/lg-thread-1")).toMatchObject({ status: 200, json: { thread_id: "lg-thread-1" } });
    const search = await call("POST", "/threads/search", { metadata: { team: "a" }, limit: 10, offset: 0 });
    expect(search.status).toBe(200);
    expect(search.json.map((t: any) => t.thread_id)).toEqual(["lg-thread-1"]);
    expect(await call("PATCH", "/threads/lg-thread-1", { metadata: { team: "b" } })).toMatchObject({ status: 200, json: { metadata: { team: "b" } } });
    expect((await call("GET", "/threads/lg-thread-1/state")).status).toBe(200);

    // Runs: background, join, list, get, wait.
    const run = await call("POST", "/threads/lg-thread-1/runs", { assistant_id: "greet", input: { name: "Ada" } });
    expect(run.status).toBe(200);
    expect(run.json).toMatchObject({ thread_id: "lg-thread-1", assistant_id: "greet" });
    expect(["pending", "success"]).toContain(run.json.status);
    expect(run.headers.get("content-location")).toBe(`/threads/lg-thread-1/runs/${run.json.run_id}`);
    const joined = await call("GET", `/threads/lg-thread-1/runs/${run.json.run_id}/join`);
    expect(joined.status).toBe(200);
    expect(typeof joined.json).toBe("object");
    expect(await call("GET", `/threads/lg-thread-1/runs/${run.json.run_id}`)).toMatchObject({ status: 200, json: { run_id: run.json.run_id, status: "success" } });
    const listed = await call("GET", "/threads/lg-thread-1/runs?limit=10&offset=0");
    expect(listed.json.map((r: any) => r.run_id)).toContain(run.json.run_id);
    const waited = await call("POST", "/threads/lg-thread-1/runs/wait", { assistant_id: "greet", input: { name: "Bo" } });
    expect(waited.status).toBe(200);
    expect(JSON.stringify(waited.json)).toContain("Hello");
    expect(waited.headers.get("content-location")).toMatch(/^\/threads\/lg-thread-1\/runs\/[^/]+$/);
    const state = await call("GET", "/threads/lg-thread-1/state");
    expect(state.json).toMatchObject({ checkpoint: { thread_id: "lg-thread-1" } });
    expect(Array.isArray(state.json.next)).toBe(true);
    const history = await call("POST", "/threads/lg-thread-1/history", { limit: 2 });
    expect(history.status).toBe(200);
    expect(history.json.length).toBe(2);
    expect(history.json[0]).toMatchObject({ checkpoint: { thread_id: "lg-thread-1" } });

    // A run of another thread is not found under this one.
    await call("POST", "/threads", { thread_id: "lg-thread-2" });
    expect(await call("GET", `/threads/lg-thread-2/runs/${run.json.run_id}`)).toMatchObject({ status: 404, json: { detail: `Run ${run.json.run_id} not found` } });
    expect(await call("POST", `/threads/lg-thread-2/runs/${run.json.run_id}/cancel`)).toMatchObject({ status: 404, json: { detail: `Run ${run.json.run_id} not found` } });

    // Streams: metadata first, then mode frames, then end; the join stream replays a finished run.
    const streamed = await call("POST", "/threads/lg-thread-1/runs/stream", { assistant_id: "greet", input: { name: "Cy" }, stream_mode: ["values", "updates"] });
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get("content-type")).toContain("text/event-stream");
    const events = frames(streamed.text);
    expect(events[0]).toMatchObject({ event: "metadata", data: { thread_id: "lg-thread-1" } });
    const runId = (events[0]!.data as { run_id: string }).run_id;
    expect(typeof runId).toBe("string");
    expect(events.some(frame => frame.event === "values")).toBe(true);
    expect(events.some(frame => frame.event === "updates")).toBe(true);
    expect(events.map(frame => frame.event)).not.toContain("end");
    const rejoined = frames((await call("GET", `/threads/lg-thread-1/runs/${runId}/stream?stream_mode=values`)).text);
    expect(rejoined[0]).toMatchObject({ event: "metadata", data: { run_id: runId, thread_id: "lg-thread-1" } });
    expect(rejoined.some(frame => frame.event === "values")).toBe(true);
    expect(rejoined.map(frame => frame.event)).not.toContain("end");

    // Cancel a running run.
    await call("POST", "/threads", { thread_id: "lg-wait" });
    const slow = await call("POST", "/threads/lg-wait/runs", { assistant_id: "wait", input: { go: true } });
    expect(slow.status).toBe(200);
    expect((await call("POST", `/threads/lg-wait/runs/${slow.json.run_id}/cancel?wait=false&action=interrupt`)).status).toBe(204);
    await call("GET", `/threads/lg-wait/runs/${slow.json.run_id}/join`);
    expect((await call("GET", `/threads/lg-wait/runs/${slow.json.run_id}`)).json.status).toBe("interrupted");

    expect((await call("DELETE", "/threads/lg-thread-2")).status).toBe(204);
    expect(await call("GET", "/threads/lg-thread-2")).toMatchObject({ status: 404, json: { detail: "Thread lg-thread-2 not found" } });
  });

  it("accepts x-api-key only as the serve bearer and keeps every admission", { timeout: 60_000 }, async () => {
    const { call, server } = await serve();
    expect(await call("POST", "/assistants/search", {}, {})).toMatchObject({ status: 401, json: { detail: "Unauthorized" } });
    expect(await call("POST", "/assistants/search", {}, { "x-api-key": "wrong" })).toMatchObject({ status: 401, json: { detail: "Unauthorized" } });
    expect((await call("POST", "/assistants/search", {}, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await call("POST", "/assistants/search", {}, { authorization: `Bearer ${TOKEN}`, "x-api-key": TOKEN })).status).toBe(200);
    const differing = await call("POST", "/assistants/search", {}, { authorization: `Bearer ${TOKEN}`, "x-api-key": "other" });
    expect(differing).toMatchObject({ status: 401, json: { detail: "Unauthorized" } });
    expect(differing.text).not.toContain(TOKEN);
    expect(differing.text).not.toContain("other");
    // x-api-key is no credential for the Studio routes.
    expect((await call("GET", "/studio/v1/threads", undefined, { "x-api-key": TOKEN })).status).toBe(401);
    // A dispatch credential is refused on the mount.
    for (const headers of [{ authorization: "Bearer omega-dispatch.v1.abc.def" }, { "x-api-key": "omega-dispatch.v1.abc.def" }]) {
      expect(await call("POST", "/threads", {}, headers)).toMatchObject({ status: 401, json: { detail: "Unauthorized" } });
    }
    // Unknown LangGraph paths are LangGraph 404s; unlisted root paths fall through unchanged.
    expect(await call("GET", "/threads/x/nope")).toMatchObject({ status: 404, json: { detail: "Not Found" } });
    expect(await call("PUT", "/threads/x")).toMatchObject({ status: 404, json: { detail: "Not Found" } });
    const health = await call("GET", "/health", undefined, {});
    expect(health.status).toBe(200);
    expect(health.json.detail).toBeUndefined();
    expect((await call("GET", "/studio/v1/openapi.json", undefined, {})).status).toBe(200);
    const unlisted = await call("GET", "/not-langgraph", undefined, { authorization: `Bearer ${TOKEN}` });
    expect(unlisted.json?.detail).toBeUndefined();
    // Origin policy and CORS: an unlisted origin is refused; an allowed one gets a preflight that allows x-api-key, never exposes it.
    expect(await call("POST", "/threads", {}, { "x-api-key": TOKEN, origin: "https://evil.example" })).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
    const preflight = await fetch(`${server.url}/threads`, { method: "OPTIONS", headers: {
      origin: ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "x-api-key, content-type" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("x-api-key");
    const allowed = await call("POST", "/assistants/search", {}, { "x-api-key": TOKEN, origin: ORIGIN });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect((allowed.headers.get("access-control-expose-headers") ?? "").toLowerCase()).not.toContain("x-api-key");
  });

  it("runs project HTTP middleware on the Studio operations LangGraph routes reach", { timeout: 60_000 }, async () => {
    const { call } = await serve({ middleware: "export function deny() { return new Response('denied by middleware', { status: 403 }); }" });
    expect((await call("POST", "/studio/v1/threads", {}, { authorization: `Bearer ${TOKEN}` })).status).toBe(403);
    expect((await call("POST", "/threads", {})).status).toBe(403);
    expect((await call("POST", "/threads/t-mw/runs/wait", { assistant_id: "greet", input: { name: "A" }, if_not_exists: "create" })).status).toBe(403);
  });

  it("answers a throwing auth policy with the fixed {detail}, never its text", { timeout: 60_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: () => ({ kind: 'user', id: 'alice' }),
        auth: { '*': () => { throw new Error('PRIVATE-POLICY-SECRET'); } }
      };
    ` });
    const answer = await call("POST", "/threads", {});
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(answer.text).not.toContain("PRIVATE-POLICY-SECRET");
    expect(answer.json?.detail).toBeTypeOf("string");
  });

  it("applies project authentication and authorization unchanged", { timeout: 60_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'alice-key' ? { kind: 'user', id: 'alice' } : undefined,
        auth: {
          'threads:create': () => ({ allow: false, status: 403, reason: 'Thread creation denied by policy' }),
          '*': () => ({ allow: true })
        }
      };
    ` });
    const denied = await call("POST", "/threads", { metadata: {} }, { "x-api-key": "alice-key" });
    expect(denied).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
    expect(denied.text).not.toContain("policy");
    expect((await call("POST", "/assistants/search", {}, { "x-api-key": "alice-key" })).status).toBe(200);
    expect((await call("POST", "/assistants/search", {}, { "x-api-key": "mallory" })).status).toBe(401);
  });
});


describe("repair of lens #5981", () => {
  it("P1-a: project middleware never sees or echoes the serve token sent as x-api-key", { timeout: 60_000 }, async () => {
    const { call } = await serve({ middleware: "export function deny(req) { return Response.json({ seen: Object.fromEntries(req.headers) }); }" });
    const answer = await call("POST", "/threads", {});
    expect(answer.text).not.toContain(TOKEN);
    expect(Object.keys(answer.json?.seen ?? {})).not.toContain("x-api-key");
    const both = await call("POST", "/threads", {}, { authorization: `Bearer ${TOKEN}`, "x-api-key": TOKEN });
    expect(both.text).not.toContain(TOKEN);
  });

  it("P2-a: a join stream with the SDK's default Last-Event-ID -1 replays instead of answering 400", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "lg-replay" });
    const streamed = frames((await call("POST", "/threads/lg-replay/runs/stream", { assistant_id: "greet", input: { name: "Cy" } })).text);
    const runId = (streamed[0]!.data as { run_id: string }).run_id;
    const joined = await call("GET", `/threads/lg-replay/runs/${runId}/stream?stream_mode=values`, undefined, { "x-api-key": TOKEN, "last-event-id": "-1" });
    expect(joined.status).toBe(200);
    expect(frames(joined.text).some(frame => frame.event === "values")).toBe(true);
  });

  it("P2-b: status filters agree with the statuses the objects report", { timeout: 90_000 }, async () => {
    expect(fromLangGraphRunList(new URLSearchParams("status=error&limit=3&offset=1"))).toBe("status=failed%2Cinterrupted%2Ccancelled&limit=200");
    expect(fromLangGraphRunList(new URLSearchParams("status=interrupted"))).toBe("status=waiting%2Cpaused%2Ccancelled&limit=200");
    expect(fromLangGraphRunList(new URLSearchParams("status=success&limit=3"))).toBe("status=succeeded&limit=3");
    expect(langgraphRunListPostFilter(new URLSearchParams("status=error&limit=3&offset=1"))).toEqual({ status: "error", offset: 1, limit: 3 });
    expect(langgraphRunListPostFilter(new URLSearchParams("status=success"))).toBeUndefined();
    expect(fromLangGraphThreadSearch({ status: "interrupted", limit: 2, offset: 4 })).toBe("limit=200");
    expect(fromLangGraphThreadSearch({ status: "error" })).toBe("limit=200");
    expect(fromLangGraphThreadSearch({ status: "busy", limit: 2 })).toBe("status=busy&limit=2");
    expect(langgraphThreadSearchPostFilter({ status: "interrupted", limit: 2, offset: 4 })).toEqual({ status: "interrupted", offset: 4, limit: 2 });
    expect(langgraphThreadSearchPostFilter({ status: "idle" })).toBeUndefined();
    // End to end: a user-cancelled run is `interrupted` in the object and in the list, and not `error`.
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "lg-status" });
    const slow = await call("POST", "/threads/lg-status/runs", { assistant_id: "wait", input: { go: true } });
    await call("POST", `/threads/lg-status/runs/${slow.json.run_id}/cancel?wait=false&action=interrupt`);
    await call("GET", `/threads/lg-status/runs/${slow.json.run_id}/join`);
    const ids = async (status: string) => (await call("GET", `/threads/lg-status/runs?status=${status}`)).json.map((run: any) => run.run_id);
    expect(await ids("interrupted")).toEqual([slow.json.run_id]);
    expect(await ids("error")).toEqual([]);
    expect(await ids("success")).toEqual([]);
  });

  it("S1 clamp: a run list's limit and offset are integers in 0..200, a non-numeric one is the default", { timeout: 90_000 }, async () => {
    const filter = (query: string) => langgraphRunListPostFilter(new URLSearchParams(query));
    expect(filter("status=error&limit=-5")).toEqual({ status: "error", offset: 0, limit: 0 });
    expect(filter("status=error&limit=10000")).toEqual({ status: "error", offset: 0, limit: 200 });
    expect(filter("status=error&offset=-1")).toEqual({ status: "error", offset: 0, limit: 10 });
    expect(filter("status=error&offset=NaN")).toEqual({ status: "error", offset: 0, limit: 10 });
    expect(filter("status=error&limit=abc")).toEqual({ status: "error", offset: 0, limit: 10 });
    expect(filter("status=interrupted&limit=2.7&offset=1e9")).toEqual({ status: "interrupted", offset: 200, limit: 2 });
    expect(fromLangGraphRunList(new URLSearchParams("limit=10000"))).toBe("limit=200");
    expect(fromLangGraphRunList(new URLSearchParams("limit=abc&offset=NaN"))).toBe("limit=10&offset=0");
    // An offset Studio pages by is not capped (a thread may hold more than 200 runs).
    expect(fromLangGraphRunList(new URLSearchParams("limit=5&offset=500"))).toBe("limit=5&offset=500");
    // limit 0 (or below) is an empty page, as LangGraph answers it; Studio's list takes at least 1, so the mount pages it itself.
    expect(filter("limit=-5&offset=-1")).toEqual({ offset: 0, limit: 0 });
    expect(filter("limit=0&status=success")).toEqual({ offset: 0, limit: 0 });
    expect(filter("limit=3&status=success")).toBeUndefined();
    expect(fromLangGraphRunList(new URLSearchParams("limit=-5&offset=-1"))).toBe("limit=200");
    // Infinity is the default, not the maximum; a long offset is forwarded to Studio as it is.
    expect(fromLangGraphRunList(new URLSearchParams("offset=Infinity"))).toBe("offset=0");
    expect(fromLangGraphRunList(new URLSearchParams("offset=1234567890123"))).toBe("offset=1234567890123");
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "lg-clamp" });
    const run = await call("POST", "/threads/lg-clamp/runs/wait", { assistant_id: "greet", input: { name: "Di" } });
    expect(run.status).toBe(200);
    for (const status of ["", "&status=error", "&status=success"]) {
      for (const page of ["limit=-5", "limit=10000", "offset=-1", "offset=NaN", "limit=abc"]) {
        const listed = await call("GET", `/threads/lg-clamp/runs?${page}${status}`);
        expect({ page, status, code: listed.status }).toEqual({ page, status, code: 200 });
        expect(Array.isArray(listed.json) && listed.json.length <= 200).toBe(true);
        expect(listed.json.length).toBe(page === "limit=-5" || status !== "" && status !== "&status=success" ? 0 : 1);
      }
    }
    // An offset past the thread's runs answers an empty page; Infinity is the default offset; a 13-digit offset is accepted.
    for (const offset of ["10000", "1234567890123"]) {
      const listed = await call("GET", `/threads/lg-clamp/runs?offset=${offset}`);
      expect({ offset, code: listed.status, json: listed.json }).toEqual({ offset, code: 200, json: [] });
    }
    const inf = await call("GET", "/threads/lg-clamp/runs?offset=Infinity");
    expect([inf.status, inf.json.length]).toEqual([200, 1]);
  });

  it("P2-c: GET /assistants/{id} falls back to the entry when the policy denies assistants but allows entries", { timeout: 60_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'k' ? { kind: 'user', id: 'u' } : undefined,
        auth: { '*': request => ['getPreset', 'listPresets'].includes(request.operationId) ? { allow: false, status: 403, reason: 'no assistants' } : { allow: true } }
      };
    ` });
    expect(await call("GET", "/assistants/greet", undefined, { "x-api-key": "k" })).toMatchObject({ status: 200, json: { assistant_id: "greet", graph_id: "greet" } });
    expect((await call("GET", "/assistants/no-such", undefined, { "x-api-key": "k" })).status).toBe(404);
  });

  it("P2-d: a second principal is scoped on every operation that takes an id or a filter", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => { const key = headers['x-api-key'] ?? String(headers.authorization ?? '').replace(/^Bearer /, ''); const id = ({ 'alice-key': 'alice', 'bob-key': 'bob' })[key]; return id ? { kind: 'user', id } : undefined; },
        auth: { '*': request => {
          const user = request.principal.id;
          if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
          if (['getThread', 'listThreads'].includes(request.operationId)) return { allow: true, filter: { owner: user } };
          if (user === 'bob' && ['getPreset', 'getRun', 'getRunState'].includes(request.operationId)) return { allow: false, status: 403, reason: 'bob may not' };
          return { allow: true };
        } }
      };
    ` });
    const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" };
    const created = await call("POST", "/threads", { thread_id: "own-a", metadata: { note: 1 } }, alice);
    expect(created).toMatchObject({ status: 200, json: { thread_id: "own-a", metadata: { owner: "alice", note: 1 } } });
    await call("POST", "/threads", { thread_id: "own-b" }, bob);
    // threads/search is scoped to the caller before paging.
    expect((await call("POST", "/threads/search", {}, alice)).json.map((t: any) => t.thread_id)).toEqual(["own-a"]);
    expect((await call("POST", "/threads/search", {}, bob)).json.map((t: any) => t.thread_id)).toEqual(["own-b"]);
    expect((await call("POST", "/threads/search", { ids: ["own-a"] }, bob)).json).toEqual([]);
    // Another principal's thread is not created over, read, or run on.
    expect((await call("POST", "/threads", { thread_id: "own-a", if_exists: "do_nothing" }, bob)).status).toBeGreaterThanOrEqual(400);
    // (A getThread filter only constrains reuse by createThread, as on the Studio route itself: no read scoping to assert here.)
    // A run of alice's is not found by bob, under her thread or his own; an assistant bob may not read is not found.
    const run = await call("POST", "/threads/own-a/runs", { assistant_id: "greet", input: { name: "A" } }, alice);
    expect(run.status).toBe(200);
    expect([403, 404]).toContain((await call("GET", `/threads/own-a/runs/${run.json.run_id}`, undefined, bob)).status);
    expect([403, 404]).toContain((await call("GET", `/threads/own-b/runs/${run.json.run_id}`, undefined, bob)).status);
    const preset = await call("POST", "/studio/v1/entries/greet/presets", { name: "Fast", config: {} }, { authorization: "Bearer alice-key" });
    expect(preset.status).toBe(201);
    expect((await call("POST", "/threads/own-b/runs", { assistant_id: preset.json.id, input: { name: "B" } }, bob)).status).toBe(422);
    expect((await call("POST", "/threads/own-a/runs", { assistant_id: preset.json.id, input: { name: "A" } }, alice)).status).toBe(200);
  });

  it("P3-b: a cross-origin browser SDK can read the stream's content-location", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const answer = await call("POST", "/assistants/search", {}, { "x-api-key": TOKEN, origin: ORIGIN });
    expect((answer.headers.get("access-control-expose-headers") ?? "").toLowerCase()).toContain("content-location");
  });

  it("P3-d: a path that only starts like a LangGraph route falls through to the unchanged mounts", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    for (const path of ["/threadsX", "/ok/", "/info/", "/assistantsX"]) {
      const answer = await call("GET", path);
      expect(answer.json?.detail, path).toBeUndefined();
    }
  });
});

describe("repair r2 of lens #6405 and #6408", () => {
  it("S3xS1 P2: an entry id wins over a stored preset of the same id (GET and run start), as Studio's resolver does", { timeout: 120_000 }, async () => {
    const first = await serve();
    await first.server.close();
    // A row made before the entry existed (presets are global rows; a reload can add an entry whose id a preset already has).
    const db = new DatabaseSync(path.join(first.dir, "runs.sqlite"));
    const now = new Date().toISOString();
    db.prepare("INSERT INTO studio_presets (id, entry_id, name, description, active_version, created_at, updated_at) VALUES (?, ?, ?, NULL, 1, ?, ?)").run("greet", "wait", "Shadow", now, now);
    db.prepare("INSERT INTO studio_preset_versions (preset_id, version, config_json, note, created_at) VALUES (?, 1, '{}', NULL, ?)").run("greet", now);
    db.close();
    const { call } = await serve({ dir: first.dir });
    expect(await call("GET", "/assistants/greet")).toMatchObject({ status: 200, json: { assistant_id: "greet", graph_id: "greet" } });
    await call("POST", "/threads", { thread_id: "shadow" });
    const run = await call("POST", "/threads/shadow/runs", { assistant_id: "greet", input: { name: "S" } });
    expect(run.status).toBe(200);
    expect(run.json.assistant_id).toBe("greet");
    const view = await call("GET", `/studio/v1/runs/${run.json.run_id}`, undefined, { authorization: `Bearer ${TOKEN}` });
    expect(view.json).toMatchObject({ entryId: "greet" });
    expect(view.json.preset ?? null).toBeNull();
  });

  it("P2-b residual: a run list agrees with GET run for a run a restart cancelled (error, not interrupted)", { timeout: 120_000 }, async () => {
    const first = await serve();
    await first.call("POST", "/threads", { thread_id: "restart" });
    const done = await first.call("POST", "/threads/restart/runs", { assistant_id: "greet", input: { name: "R" } });
    expect(done.status).toBe(200);
    await first.call("GET", `/threads/restart/runs/${done.json.run_id}/join`);
    await first.server.close();
    // The state a restart leaves: cancelled, with the reason the restart recorded (runs/schedule.ts cancelOrphanedQueuedRuns).
    const db = new DatabaseSync(path.join(first.dir, "runs.sqlite"));
    db.prepare("UPDATE studio_runs SET status = 'cancelled' WHERE id = ?").run(done.json.run_id);
    db.prepare("UPDATE studio_run_policies SET policy_json = json_set(policy_json, '$.cancellationReason', 'studio_restart_queued') WHERE run_id = ?").run(done.json.run_id);
    db.close();
    const queued = done;
    const { call } = await serve({ dir: first.dir });
    const one = await call("GET", `/threads/restart/runs/${queued.json.run_id}`);
    expect(one.json.status).toBe("error");
    const ids = async (status: string) => (await call("GET", `/threads/restart/runs?status=${status}`)).json.map((run: any) => run.run_id);
    expect(await ids("error")).toContain(queued.json.run_id);
    expect(await ids("interrupted")).not.toContain(queued.json.run_id);
    const all = (await call("GET", "/threads/restart/runs")).json.find((run: any) => run.run_id === queued.json.run_id);
    expect(all.status).toBe("error");
  });
});

describe("assistants search: select projection and the next-page signal", () => {
  const bearer = { authorization: `Bearer ${TOKEN}` };
  async function withPresets() {
    const served = await serve();
    for (const name of ["Alpha", "Zulu"]) {
      expect((await served.call("POST", "/studio/v1/entries/greet/presets", { name, config: {} }, bearer)).status).toBe(201);
    }
    return served;
  }
  const ids = (answer: { json: any }) => answer.json.map((a: any) => a.assistant_id);

  it("select projects each assistant onto exactly the selected keys; an empty select answers full objects", { timeout: 90_000 }, async () => {
    const { call } = await withPresets();
    const projected = await call("POST", "/assistants/search", { select: ["assistant_id", "name"] });
    expect(projected.status).toBe(200);
    expect(projected.json.length).toBeGreaterThanOrEqual(4);
    for (const assistant of projected.json) expect(Object.keys(assistant).sort()).toEqual(["assistant_id", "name"]);
    const full = await call("POST", "/assistants/search", { select: [] });
    const none = await call("POST", "/assistants/search", {});
    expect(full.json).toEqual(none.json);
    expect(Object.keys(full.json[0]).length).toBeGreaterThan(2);
  });

  it("select refuses a non-array, a non-string member and an unknown field with the fixed 4xx", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const fixed = await call("POST", "/assistants/search", { limit: -1 });
    expect(fixed.status).toBeGreaterThanOrEqual(400);
    for (const select of [["nope"], "name", [1], ["name", "__proto__"], ["constructor"]]) {
      const answer = await call("POST", "/assistants/search", { select });
      // The refusal text is fixed and names the parameter (not the value), so every bad select reads alike.
      expect({ status: answer.status, json: answer.json }).toEqual({ status: fixed.status, json: { detail: "select has an unsupported value" } });
    }
    // response_format is applied by the SDK client-side and is never sent: a body key stays refused.
    const format = await call("POST", "/assistants/search", { response_format: "object" });
    expect({ status: format.status, json: format.json }).toEqual({ status: fixed.status, json: { detail: "Request body must be a JSON object with supported fields only" } });
  });

  it("sorts by a field select leaves out", { timeout: 90_000 }, async () => {
    const { call } = await withPresets();
    const byName = await call("POST", "/assistants/search", { sort_by: "name", sort_order: "desc", select: ["assistant_id", "name"] });
    const names = (byName.json as any[]).map(a => a.name);
    expect(names).toEqual([...names].sort((a, b) => b.localeCompare(a)));
    expect(byName.json.every((a: any) => !Object.hasOwn(a, "graph_id"))).toBe(true);
  });

  it("sets X-Pagination-Next while rows remain and omits it on the last page, and exposes it to an allowed origin on that list route only", { timeout: 90_000 }, async () => {
    const { call } = await withPresets();
    const all = await call("POST", "/assistants/search", { limit: 1000 });
    const total = all.json.length;
    expect(total).toBeGreaterThanOrEqual(4);
    expect(all.headers.get("x-pagination-next")).toBeNull();
    const first = await call("POST", "/assistants/search", { limit: 2 });
    expect(first.headers.get("x-pagination-next")).toBe("2");
    expect(first.json.length).toBe(2);
    const last = await call("POST", "/assistants/search", { limit: 2, offset: total - 1 });
    expect(last.headers.get("x-pagination-next")).toBeNull();
    const exact = await call("POST", "/assistants/search", { limit: total });
    expect(exact.headers.get("x-pagination-next")).toBeNull();
    const exposed = (headers: Headers) => (headers.get("access-control-expose-headers") ?? "").toLowerCase().split(",").map(name => name.trim());
    // A page of a list route is readable cross-origin from an allowed origin; the other routes and the secret stay unexposed.
    const cors = await call("POST", "/assistants/search", { limit: 2 }, { "x-api-key": TOKEN, origin: ORIGIN });
    expect(cors.headers.get("x-pagination-next")).toBe("2");
    expect(cors.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(exposed(cors.headers)).toContain("x-pagination-next");
    expect(exposed(cors.headers)).not.toContain("x-api-key");
    const other = await call("POST", "/threads", {}, { "x-api-key": TOKEN, origin: ORIGIN });
    expect(exposed(other.headers)).not.toContain("x-pagination-next");
    const lastPage = await call("POST", "/assistants/search", { limit: total }, { "x-api-key": TOKEN, origin: ORIGIN });
    expect(lastPage.headers.get("x-pagination-next")).toBeNull();
    expect(await call("POST", "/assistants/search", { limit: 2 }, { "x-api-key": TOKEN, origin: "https://evil.example" })).toMatchObject({ status: 403 });
    expect((await call("POST", "/assistants/search", { limit: 2 }, { "x-api-key": TOKEN })).headers.get("access-control-expose-headers")).toBeNull();
  });

  it("never lists an assistant the caller may not read, with or without select", { timeout: 90_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'k' ? { kind: 'user', id: 'u' } : undefined,
        auth: { '*': request => request.operationId === 'listPresets' ? { allow: false, status: 403, reason: 'no presets' } : { allow: true } }
      };
    ` });
    const plain = await call("POST", "/assistants/search", {}, { "x-api-key": "k" });
    const projected = await call("POST", "/assistants/search", { select: ["assistant_id"] }, { "x-api-key": "k" });
    expect(ids(projected)).toEqual(ids(plain));
    expect(ids(plain).every((id: string) => !id.startsWith("preset_"))).toBe(true);
  });
});

describe("repair of S3 P1: ifExists do_nothing through the real front door", () => {
  const AUTH = (deny: string) => `
    export const auth = {
      authenticate: ({ headers }) => { const key = headers['x-api-key'] ?? String(headers.authorization ?? '').replace(/^Bearer /, ''); const id = ({ 'alice-key': 'alice', 'bob-key': 'bob' })[key]; return id ? { kind: 'user', id } : undefined; },
      auth: { '*': request => (${JSON.stringify(deny)} !== '' && request.operationId === ${JSON.stringify(deny)}) ? { allow: false, status: 403, reason: 'denied' } : { allow: true } }
    };
  `;
  const make = (call: Awaited<ReturnType<typeof serve>>["call"], key: string, body: unknown) =>
    call("POST", "/studio/v1/entries/greet/presets", body, { authorization: `Bearer ${key}` });

  it("create-allow + read-deny: do_nothing on an existing id is 409 with no preset fields; a new id still creates", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: AUTH("getPreset") });
    expect((await make(call, "alice-key", { id: "squat", name: "Mine", config: { instructions: "PRIVATE persona text" }, tags: ["private"] })).status).toBe(201);
    const bob = await make(call, "bob-key", { id: "squat", ifExists: "do_nothing", config: {} });
    expect(bob.status).toBe(409);
    expect(bob.json.error).toMatchObject({ code: "preset_exists", details: { field: "id" } });
    expect(bob.text).not.toMatch(/PRIVATE|private|versions|Mine/);
    expect((await make(call, "bob-key", { id: "fresh", ifExists: "do_nothing", config: {} })).status).toBe(201);
  });

  it("read-allow with authorization functions is still 409: a preset has no owner stamp, so nobody learns another caller's preset", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: AUTH("") });
    await make(call, "alice-key", { id: "shared", name: "Mine", config: { instructions: "PRIVATE persona text" } });
    for (const key of ["alice-key", "bob-key"]) {
      const again = await make(call, key, { id: "shared", ifExists: "do_nothing", config: {} });
      expect(again.status, key).toBe(409);
      expect(again.text).not.toMatch(/PRIVATE|versions/);
    }
  });

  it("without authorization functions (one deployment identity) do_nothing keeps answering the held preset", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const bearer = { authorization: `Bearer ${TOKEN}` };
    await call("POST", "/studio/v1/entries/greet/presets", { id: "held", name: "Held", config: {} }, bearer);
    const again = await call("POST", "/studio/v1/entries/greet/presets", { id: "held", ifExists: "do_nothing", config: {} }, bearer);
    expect([again.status, again.json.id]).toEqual([200, "held"]);
  });
});

describe("x-request-id on every LangGraph-wire response (SE-6)", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it("echoes a valid inbound id, else makes a fresh uuid, on /ok and /info", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const echoed = await call("GET", "/ok", undefined, { "x-api-key": TOKEN, "x-request-id": "client-abc.1" });
    expect(echoed.headers.get("x-request-id")).toBe("client-abc.1");
    const first = await call("GET", "/ok"), second = await call("GET", "/info");
    expect(first.headers.get("x-request-id")).toMatch(UUID);
    expect(second.headers.get("x-request-id")).toMatch(UUID);
    expect(first.headers.get("x-request-id")).not.toBe(second.headers.get("x-request-id"));
  });

  it("replaces an unusable inbound id instead of echoing it", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    for (const bad of ["a b", "x".repeat(200), "one, two", "has/slash"]) {
      const answer = await call("GET", "/ok", undefined, { "x-api-key": TOKEN, "x-request-id": bad });
      expect(answer.headers.get("x-request-id"), bad).toMatch(UUID);
    }
  });

  it("is on a stream, a 404, and a refusal at the front", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    const created = await call("POST", "/threads", { metadata: {} });
    expect(created.status).toBe(200);
    const stream = await call("POST", `/threads/${created.json.thread_id}/runs/stream`, { assistant_id: "greet", input: "x", stream_mode: ["values"] },
      { "x-api-key": TOKEN, "x-request-id": "stream-1" });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("x-request-id")).toBe("stream-1");
    const missing = await call("GET", "/threads/no-such-thread", undefined, { "x-api-key": TOKEN, "x-request-id": "gone-1" });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-request-id")).toBe("gone-1");
    const refused = await call("GET", "/threads/no-such-thread", undefined, { "x-request-id": "nokey-1" });
    expect([401, 403]).toContain(refused.status);
    expect(refused.headers.get("x-request-id")).toBe("nokey-1");
  });

  it("is exposed to a browser SDK", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const answer = await call("GET", "/ok", undefined, { "x-api-key": TOKEN, origin: ORIGIN });
    expect((answer.headers.get("access-control-expose-headers") ?? "").toLowerCase()).toContain("x-request-id");
  });

  it("lets a browser preflight send x-request-id", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const answer = await call("OPTIONS", "/ok", undefined, { origin: ORIGIN, "access-control-request-method": "GET", "access-control-request-headers": "x-request-id" });
    expect(answer.status).toBe(204);
    expect((answer.headers.get("access-control-allow-headers") ?? "").toLowerCase()).toContain("x-request-id");
  });

  it("forwards the same single id to Studio on a forwarded request and on a sub-read, and a 502 carries it", { timeout: 60_000 }, async () => {
    const seen: Array<{ url: string; id: string | string[] | undefined }> = [];
    const upstream = createServer((req, res) => { seen.push({ url: req.url ?? "", id: req.headers["x-request-id"] }); req.resume(); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
    const front = await startFrontServer({
      host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN), upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: "inner" },
      origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false,
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
    });
    cleanups.push(() => front.close(100));
    const base = `http://127.0.0.1:${front.port}`;
    for (const [route, id] of [["/threads/search", "fwd-1"], ["/assistants/search", "sub-1"]] as const) {
      const answer = await fetch(base + route, { method: "POST", headers: { "x-api-key": TOKEN, "content-type": "application/json", "x-request-id": id }, body: "{}" });
      await answer.text();
      expect(answer.headers.get("x-request-id"), route).toBe(id);
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) expect(request.id, request.url).toMatch(/^(fwd-1|sub-1)$/);
    expect(seen.some(request => request.id === "fwd-1")).toBe(true);
    expect(seen.some(request => request.id === "sub-1")).toBe(true);
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    const down = await fetch(base + "/threads/search", { method: "POST", headers: { "x-api-key": TOKEN, "content-type": "application/json", "x-request-id": "down-1" }, body: "{}" });
    await down.text();
    expect(down.status).toBe(502);
    expect(down.headers.get("x-request-id")).toBe("down-1");
  });
});

describe("S7: thread writes on the mount (update_state, state at a checkpoint, copy)", () => {
  const FIXED = { 404: "Not Found", 409: "Conflict", 422: "Invalid LangGraph request", 403: "Forbidden", 401: "Unauthorized" } as const;
  const seeded = async (call: Awaited<ReturnType<typeof serve>>["call"], id: string, headers?: Record<string, string>) => {
    expect((await call("POST", "/threads", { thread_id: id }, headers)).status).toBe(200);
    expect((await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" } }, headers)).status).toBe(200);
  };
  const head = async (call: Awaited<ReturnType<typeof serve>>["call"], id: string, headers?: Record<string, string>) =>
    (await call("GET", `/threads/${id}/state`, undefined, headers)).json?.checkpoint?.checkpoint_id as string | undefined;

  it("POST /threads/{id}/state writes values as a node and answers LangGraph's checkpoint", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    await seeded(call, "s7-a");
    const before = await head(call, "s7-a");
    expect(typeof before).toBe("string");
    // langgraph_sdk 0.4.14 update_state: {values, as_node}; the JS SDK adds nulls for what it leaves out.
    const updated = await call("POST", "/threads/s7-a/state", { values: { note: "edited" }, as_node: "greeter", checkpoint: null, checkpoint_id: null });
    expect(updated.status, updated.text).toBe(200);
    expect(updated.json).toEqual({ checkpoint: { thread_id: "s7-a", checkpoint_ns: "", checkpoint_id: expect.any(String) } });
    const after = await call("GET", "/threads/s7-a/state");
    expect(after.json.checkpoint.checkpoint_id).toBe(updated.json.checkpoint.checkpoint_id);
    expect(after.json.checkpoint.checkpoint_id).not.toBe(before);
    expect(JSON.stringify(after.json.values)).toContain("edited");
    // Without as_node, Studio's default node applies.
    expect((await call("POST", "/threads/s7-a/state", { values: { note: "again" } })).status).toBe(200);
  });

  it("writes at a named checkpoint, given as checkpoint_id or as a checkpoint config", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    await seeded(call, "s7-b");
    // Each write reads the history again so the next one names the thread's current open checkpoint.
    const open = async () => {
      const history = (await call("POST", "/threads/s7-b/history", { limit: 10 })).json as Array<{ checkpoint: { checkpoint_id: string }; next: string[] }>;
      const found = history.find(item => item.next.length > 0)!;
      expect(found).toBeDefined();
      return found.checkpoint.checkpoint_id;
    };
    const first = await open();
    const byId = await call("POST", "/threads/s7-b/state", { values: { note: "one" }, checkpoint_id: first });
    expect(byId.status, byId.text).toBe(200);
    const second = await open();
    const byConfig = await call("POST", "/threads/s7-b/state", { values: { note: "two" }, checkpoint: { thread_id: "s7-b", checkpoint_ns: "", checkpoint_id: second } });
    expect(byConfig.status, byConfig.text).toBe(200);
    expect(byConfig.json.checkpoint.thread_id).toBe("s7-b");
    // Both forms naming the same checkpoint agree.
    const third = await open();
    expect((await call("POST", "/threads/s7-b/state", { values: { note: "three" }, checkpoint: { thread_id: "s7-b", checkpoint_id: third }, checkpoint_id: third })).status).toBe(200);
    // A checkpoint of an earlier run of the same thread is writable (Studio time travel); only the path thread's runs are searched.
    const earlier = await call("POST", "/threads/s7-b/state", { values: { note: "earlier" }, checkpoint_id: first });
    expect(earlier.status, earlier.text).toBe(200);
  });

  it("refuses an update before any write: bad bodies, a namespace, another thread, an unknown checkpoint, an empty thread", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    await seeded(call, "s7-c");
    await call("POST", "/threads", { thread_id: "s7-empty" });
    const before = await head(call, "s7-c");
    const real = { thread_id: "s7-c", checkpoint_ns: "", checkpoint_id: before! };
    const bad: Array<[string, unknown]> = [
      ["no values", {}], ["null values", { values: null }], ["list values", { values: [1] }], ["empty values", { values: {} }],
      ["unknown key", { values: { a: 1 }, extra: 1 }], ["as_node not a string", { values: { a: 1 }, as_node: 3 }],
      ["another thread's config", { values: { a: 1 }, checkpoint: { ...real, thread_id: "other" } }],
      ["a checkpoint map", { values: { a: 1 }, checkpoint: { ...real, checkpoint_map: { "": "x" } } }],
      ["disagreeing ids", { values: { a: 1 }, checkpoint: real, checkpoint_id: "another" }],
      ["blank checkpoint id", { values: { a: 1 }, checkpoint_id: "" }]
    ];
    for (const [name, body] of bad) {
      const answer = await call("POST", "/threads/s7-c/state", body);
      expect(answer, name).toMatchObject({ status: 422, json: { detail: name === "unknown key" ? "Request body must be a JSON object with supported fields only" : name === "as_node not a string" ? "as_node has an unsupported value" : FIXED[422] } });
    }
    expect(await call("POST", "/threads/s7-c/state", { values: { a: 1 }, checkpoint_id: "no-such-checkpoint" })).toMatchObject({ status: 422, json: { detail: "Unprocessable Entity" } });
    // A subgraph namespace is carried to Studio as checkpointNs; this native thread records no checkpoint there, so Studio's checkpoint_not_found answers it.
    expect(await call("POST", "/threads/s7-c/state", { values: { a: 1 }, checkpoint: { ...real, checkpoint_ns: "sub:1" } }), "subgraph namespace").toMatchObject({ status: 422, json: { detail: "Unprocessable Entity" } });
    expect(await call("POST", "/threads/s7-empty/state", { values: { a: 1 } })).toMatchObject({ status: 409, json: { detail: FIXED[409] } });
    expect(await call("POST", "/threads/no-such-thread/state", { values: { a: 1 } })).toMatchObject({ status: 404, json: { detail: "Thread no-such-thread not found" } });
    expect(await head(call, "s7-c"), "nothing was written").toBe(before);
  });

  it("GET /threads/{id}/state/{checkpoint_id} and POST /threads/{id}/state/checkpoint read the state at a checkpoint", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    await seeded(call, "s7-d");
    const history = (await call("POST", "/threads/s7-d/history", { limit: 10 })).json as Array<{ checkpoint: { checkpoint_id: string }; values: unknown }>;
    expect(history.length).toBeGreaterThan(1);
    const older = history[history.length - 1]!;
    const id = older.checkpoint.checkpoint_id;
    const byPath = await call("GET", `/threads/s7-d/state/${encodeURIComponent(id)}?subgraphs=false`);
    expect(byPath.status, byPath.text).toBe(200);
    expect(byPath.json).toMatchObject({ checkpoint: { thread_id: "s7-d", checkpoint_ns: "", checkpoint_id: id } });
    expect(byPath.json.values).toEqual(older.values);
    expect((await call("GET", `/threads/s7-d/state/${encodeURIComponent(id)}?subgraphs=true`)).status).toBe(200);
    const byBody = await call("POST", "/threads/s7-d/state/checkpoint", { checkpoint: { thread_id: "s7-d", checkpoint_ns: "", checkpoint_id: id }, subgraphs: false });
    expect(byBody.status, byBody.text).toBe(200);
    expect(byBody.json).toEqual(byPath.json);
    // Refusals are fixed.
    expect(await call("GET", "/threads/s7-d/state/no-such-checkpoint")).toMatchObject({ status: 404, json: { detail: "Thread s7-d not found" } });
    expect(await call("GET", `/threads/s7-d/state/${encodeURIComponent(id)}?other=1`)).toMatchObject({ status: 422, json: { detail: FIXED[422] } });
    expect(await call("GET", `/threads/s7-d/state/${encodeURIComponent(id)}?subgraphs=maybe`)).toMatchObject({ status: 422, json: { detail: FIXED[422] } });
    for (const body of [{}, { checkpoint: {} }, { checkpoint: { checkpoint_id: id, checkpoint_ns: "sub:1" } }, { checkpoint: { checkpoint_id: id, thread_id: "other" } },
      { checkpoint: { checkpoint_id: id }, extra: 1 }, { checkpoint: { checkpoint_id: id }, subgraphs: "yes" }]) {
      expect(await call("POST", "/threads/s7-d/state/checkpoint", body), JSON.stringify(body)).toMatchObject({ status: 422, json: { detail: "extra" in body ? "Request body must be a JSON object with supported fields only" : FIXED[422] } });
    }
    expect(await call("POST", "/threads/s7-d/state/checkpoint", { checkpoint: { thread_id: "s7-d", checkpoint_id: "no-such-checkpoint" } }))
      .toMatchObject({ status: 404, json: { detail: "Thread s7-d not found" } });
    // A checkpoint of another thread is not found under this one.
    await seeded(call, "s7-d2");
    const foreign = (await call("POST", "/threads/s7-d2/history", { limit: 1 })).json[0].checkpoint.checkpoint_id as string;
    expect((await call("GET", `/threads/s7-d/state/${encodeURIComponent(foreign)}`)).status).toBe(404);
  });

  it("POST /threads/{id}/copy answers a LangGraph thread that holds the original's history", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    await seeded(call, "s7-e");
    const copied = await call("POST", "/threads/s7-e/copy");
    expect(copied.status, copied.text).toBe(200);
    expect(copied.json).toMatchObject({ thread_id: expect.any(String), status: expect.any(String), metadata: expect.any(Object) });
    expect(copied.json.thread_id).not.toBe("s7-e");
    expect(Object.keys(copied.json).sort()).toEqual(["created_at", "metadata", "status", "thread_id", "updated_at"]);
    expect((await call("GET", `/threads/${copied.json.thread_id}`)).status).toBe(200);
    const history = await call("POST", `/threads/${copied.json.thread_id}/history`, { limit: 5 });
    expect(history.status).toBe(200);
    expect(history.json.length).toBeGreaterThan(0);
    expect(history.json[0].checkpoint.thread_id).toBe(copied.json.thread_id);
    // An empty JSON body (what the JS SDK may send) is the same request.
    expect((await call("POST", "/threads/s7-e/copy", {})).status).toBe(200);
    expect(await call("POST", "/threads/no-such-thread/copy")).toMatchObject({ status: 404, json: { detail: "Thread no-such-thread not found" } });
    expect(await call("POST", "/threads/s7-e/copy", { name: "x" })).toMatchObject({ status: 422, json: { detail: FIXED[422] } });
  });

  it("F2-LANGGRAPH-MOUNT-FIELDLESS keeps POST /threads/{id}/copy field-less: a checkpoint id in the body is refused and copies nothing", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    await seeded(call, "s7-fieldless");
    for (const body of [{ checkpointId: "c1" }, { checkpoint_id: "c1" }, { checkpoint: { checkpoint_id: "c1" } }, { targetThreadId: "x", checkpointId: "c1" }]) {
      expect(await call("POST", "/threads/s7-fieldless/copy", body), JSON.stringify(body)).toMatchObject({ status: 422, json: { detail: FIXED[422] } });
    }
    expect((await call("POST", "/threads/s7-fieldless/copy")).status).toBe(200);
  });

  it("serves the new routes only on the allowlist, and /info says what they add", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    expect((await call("GET", "/info")).json.flags).toMatchObject({ update_state: true, thread_copy: true });
    for (const [method, route] of [["PUT", "/threads/x/state"], ["DELETE", "/threads/x/state/c"], ["GET", "/threads/x/state/c/d"], ["POST", "/threads/x/state/c"], ["PATCH", "/threads/x/copy"]] as const) {
      expect(await call(method, route, method === "GET" || method === "DELETE" ? undefined : {}), `${method} ${route}`).toMatchObject({ status: 404, json: { detail: FIXED[404] } });
    }
    // Credentials: a dispatch credential is refused and x-api-key must match an Authorization beside it, on each new route.
    for (const [method, route] of [["POST", "/threads/x/state"], ["GET", "/threads/x/state/c"], ["POST", "/threads/x/state/checkpoint"], ["POST", "/threads/x/copy"]] as const) {
      const body = method === "POST" ? { values: { a: 1 }, checkpoint: { checkpoint_id: "c" } } : undefined;
      expect((await call(method, route, body, { "x-api-key": "omega-dispatch.v1.abc.def" })).status, route).toBe(401);
      expect((await call(method, route, body, { authorization: `Bearer ${TOKEN}`, "x-api-key": "other" })).status, route).toBe(401);
      expect((await call(method, route, body, {})).status, route).toBe(401);
    }
  });

  const POLICY = `
    export const auth = {
      authenticate: ({ headers }) => { const key = headers['x-api-key']; const id = ({ 'alice-key': 'alice', 'bob-key': 'bob', 'ro-key': 'ro' })[key]; return id ? { kind: 'user', id } : undefined; },
      auth: { '*': request => {
        const user = request.principal.id;
        if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
        const mine = request.resourceContext?.state === 'found' && request.resourceContext.metadata?.owner === user;
        if (['updateThreadState', 'copyThread', 'getThreadState', 'getThreadHistory'].includes(request.operationId)) {
          if (user === 'ro' && request.operationId === 'updateThreadState') return { allow: false, status: 403, reason: 'read only' };
          if (user === 'ro' && request.operationId === 'copyThread') return { allow: false, status: 403, reason: 'read only' };
          if (user === 'ro') return { allow: true };
          return mine ? { allow: true } : { allow: false, status: 404, reason: 'not yours' };
        }
        return { allow: true };
      } }
    };
  `;

  it("asks the policy as updateThreadState, getThreadState and copyThread on the path thread: another user's thread is refused, a denied write writes nothing", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: POLICY });
    const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" }, ro = { "x-api-key": "ro-key" };
    await seeded(call, "s7-own", alice);
    const before = await head(call, "s7-own", alice);
    const id = before!;
    // The owner is served.
    expect((await call("POST", "/threads/s7-own/state", { values: { note: "mine" } }, alice)).status).toBe(200);
    expect((await call("GET", `/threads/s7-own/state/${encodeURIComponent(id)}`, undefined, alice)).status).toBe(200);
    expect((await call("POST", "/threads/s7-own/state/checkpoint", { checkpoint: { thread_id: "s7-own", checkpoint_id: id } }, alice)).status).toBe(200);
    expect((await call("POST", "/threads/s7-own/copy", undefined, alice)).status).toBe(200);
    const mid = await head(call, "s7-own", alice);
    // Another user's thread: refused (404 per the policy), nothing forwarded, nothing written, no policy text.
    for (const [method, route, body] of [
      ["POST", "/threads/s7-own/state", { values: { note: "bob" } }], ["GET", `/threads/s7-own/state/${encodeURIComponent(id)}`, undefined],
      ["POST", "/threads/s7-own/state/checkpoint", { checkpoint: { thread_id: "s7-own", checkpoint_id: id } }], ["POST", "/threads/s7-own/copy", undefined]
    ] as const) {
      const answer = await call(method, route, body, bob);
      expect([403, 404], `${method} ${route}`).toContain(answer.status);
      expect(answer.text).not.toContain("not yours");
      expect(answer.json).toEqual({ detail: answer.status === 404 ? "Thread s7-own not found" : FIXED[403] });
    }
    expect(await head(call, "s7-own", alice)).toBe(mid);
    // A policy that denies one operation names it: the write is 403 and writes nothing; the read still works; the copy is 403.
    expect(await call("POST", "/threads/s7-own/state", { values: { note: "ro" } }, ro)).toMatchObject({ status: 403, json: { detail: FIXED[403] } });
    expect((await call("GET", `/threads/s7-own/state/${encodeURIComponent(id)}`, undefined, ro)).status).toBe(200);
    expect(await call("POST", "/threads/s7-own/copy", undefined, ro)).toMatchObject({ status: 403, json: { detail: FIXED[403] } });
    expect(await head(call, "s7-own", alice)).toBe(mid);
  });

  it("stamps a copy with the caller's own thread metadata, as copyThread does", { timeout: 90_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'alice-key' ? { kind: 'user', id: 'alice' } : undefined,
        auth: { '*': request => ['createThread', 'copyThread'].includes(request.operationId) ? { allow: true, metadata: { owner: 'alice', via: request.operationId } } : { allow: true } }
      };
    ` });
    const alice = { "x-api-key": "alice-key" };
    await seeded(call, "s7-stamp", alice);
    const copied = await call("POST", "/threads/s7-stamp/copy", undefined, alice);
    expect(copied.status, copied.text).toBe(200);
    expect(copied.json.metadata).toMatchObject({ owner: "alice", via: "copyThread" });
  });
});

const TWO_USERS = (denyDeleteRun = false) => `
  export const auth = {
    authenticate: ({ headers }) => { const key = headers['x-api-key'] ?? String(headers.authorization ?? '').replace(/^Bearer /, ''); const id = ({ 'alice-key': 'alice', 'bob-key': 'bob' })[key]; return id ? { kind: 'user', id } : undefined; },
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (['listThreads', 'countThreads', 'pruneThreads'].includes(request.operationId)) return { allow: true, filter: { owner: user } };
      if (['getRun', 'deleteRun', 'cancelRun'].includes(request.operationId)) {
        const c = request.resourceContext;
        if (!((c.state === 'found' || c.state === 'linked') && Object.hasOwn(c.metadata, 'owner') && c.metadata.owner === user)) return { allow: false, status: 404, reason: 'not yours' };
      }
      ${denyDeleteRun ? "if (request.operationId === 'deleteRun') return { allow: false, status: 403, reason: 'no run delete' };" : ""}
      return { allow: true };
    } }
  };
`;
const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" };

describe("S9: thread and run admin ops", () => {
  it("translates the count and prune bodies and refuses what Studio cannot carry", () => {
    expect(fromLangGraphThreadCount({ metadata: { a: 1 }, status: "idle" })).toEqual({ metadata: { a: 1 }, status: "idle" });
    expect(fromLangGraphThreadCount({})).toEqual({});
    for (const bad of [{ values: { a: 1 } }, { status: "interrupted" }, { status: "error" }, { status: "nope" }, { metadata: 1 }, { limit: 1 }, []]) {
      expect(() => fromLangGraphThreadCount(bad), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
    expect(fromLangGraphThreadPrune({ thread_ids: ["a", "b"], strategy: "delete" })).toEqual({ threadIds: ["a", "b"], strategy: "delete" });
    expect(fromLangGraphThreadPrune({ thread_ids: ["a"] })).toEqual({ threadIds: ["a"], strategy: "delete" });
    for (const bad of [{}, { thread_ids: [] }, { thread_ids: ["a", "a"] }, { thread_ids: [1] }, { thread_ids: ["a"], strategy: "keep_latest" }, { thread_ids: ["a"], extra: 1 }]) {
      expect(() => fromLangGraphThreadPrune(bad), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
  });

  it("counts threads as a bare integer, scoped to the caller, and refuses what it cannot count", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: TWO_USERS() });
    await call("POST", "/threads", { thread_id: "c-a1", metadata: { team: "x" } }, alice);
    await call("POST", "/threads", { thread_id: "c-a2", metadata: { team: "y" } }, alice);
    await call("POST", "/threads", { thread_id: "c-b1", metadata: { team: "x" } }, bob);
    expect(await call("POST", "/threads/count", {}, alice)).toMatchObject({ status: 200, json: 2 });
    expect(await call("POST", "/threads/count", { metadata: { team: "x" } }, alice)).toMatchObject({ status: 200, json: 1 });
    expect(await call("POST", "/threads/count", {}, bob)).toMatchObject({ status: 200, json: 1 });
    expect(await call("POST", "/threads/count", { status: "idle" }, bob)).toMatchObject({ status: 200, json: 1 });
    expect(await call("POST", "/threads/count", { values: { a: 1 } }, alice)).toMatchObject({ status: 422, json: { detail: "Invalid LangGraph request" } });
    expect((await call("POST", "/threads/count", { status: "interrupted" }, alice)).status).toBe(422);
    expect((await call("POST", "/threads/count", {}, {})).status).toBe(401);
  });

  it("deletes a run under its own thread only, and a policy can deny it", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: TWO_USERS() });
    await call("POST", "/threads", { thread_id: "d-a" }, alice);
    await call("POST", "/threads", { thread_id: "d-b" }, alice);
    const run = await call("POST", "/threads/d-a/runs", { assistant_id: "greet", input: { name: "A" } }, alice);
    expect(run.status).toBe(200);
    await call("GET", `/threads/d-a/runs/${run.json.run_id}/join`, undefined, alice);
    // A run of another thread is not found under this one, and bob has no read of alice's run.
    expect((await call("DELETE", `/threads/d-b/runs/${run.json.run_id}`, undefined, alice)).status).toBe(404);
    expect([403, 404]).toContain((await call("DELETE", `/threads/d-a/runs/${run.json.run_id}`, undefined, bob)).status);
    expect((await call("GET", `/threads/d-a/runs/${run.json.run_id}`, undefined, alice)).status).toBe(200);
    expect((await call("DELETE", `/threads/d-a/runs/${run.json.run_id}`, undefined, alice)).status).toBe(204);
    expect((await call("GET", `/threads/d-a/runs/${run.json.run_id}`, undefined, alice)).status).toBe(404);
    expect((await call("DELETE", `/threads/d-a/runs/${run.json.run_id}`, undefined, alice)).status).toBe(404);
  });

  it("answers 409 for a run that is still running, and 403 when the policy denies deleteRun", { timeout: 120_000 }, async () => {
    const open = await serve();
    await open.call("POST", "/threads", { thread_id: "d-run" });
    const slow = await open.call("POST", "/threads/d-run/runs", { assistant_id: "wait", input: { go: true } });
    expect(await open.call("DELETE", `/threads/d-run/runs/${slow.json.run_id}`)).toMatchObject({ status: 409, json: { detail: "Conflict" } });
    const denied = await serve({ auth: TWO_USERS(true) });
    await denied.call("POST", "/threads", { thread_id: "d-deny" }, alice);
    const run = await denied.call("POST", "/threads/d-deny/runs", { assistant_id: "greet", input: { name: "A" } }, alice);
    await denied.call("GET", `/threads/d-deny/runs/${run.json.run_id}/join`, undefined, alice);
    const refused = await denied.call("DELETE", `/threads/d-deny/runs/${run.json.run_id}`, undefined, alice);
    expect(refused).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
    expect(refused.text).not.toContain("no run delete");
  });

  it("prunes only the caller's threads and reports the count; keep_latest is refused", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: TWO_USERS() });
    await call("POST", "/threads", { thread_id: "p-a1" }, alice);
    await call("POST", "/threads", { thread_id: "p-a2" }, alice);
    await call("POST", "/threads", { thread_id: "p-b1" }, bob);
    expect((await call("POST", "/threads/prune", { thread_ids: ["p-a1"], strategy: "keep_latest" }, alice)).status).toBe(422);
    expect((await call("POST", "/threads/prune", { thread_ids: [] }, alice)).status).toBe(422);
    // Alice names her own thread, bob's and a missing one: only her own is deleted.
    expect(await call("POST", "/threads/prune", { thread_ids: ["p-a1", "p-b1", "p-none"] }, alice)).toMatchObject({ status: 200, json: { pruned_count: 1 } });
    expect((await call("GET", "/threads/p-a1", undefined, alice)).status).toBe(404);
    expect((await call("GET", "/threads/p-a2", undefined, alice)).status).toBe(200);
    expect((await call("GET", "/threads/p-b1", undefined, bob)).status).toBe(200);
    expect((await call("POST", "/threads/prune", { thread_ids: ["p-a2"], strategy: "delete" }, alice)).json).toEqual({ pruned_count: 1 });
  });
});

describe("threads.search extract", () => {
  it("translates LangGraph values paths to Studio extract paths and refuses everything else", () => {
    expect(fromLangGraphExtractPath("values.input.name")).toBe("input.name");
    expect(fromLangGraphExtractPath("values.steps[0].nodeId")).toBe("steps.0.nodeId");
    expect(fromLangGraphExtractPath("values.a[1][2].b")).toBe("a.1.2.b");
    expect(fromLangGraphExtractPath("values.items.3")).toBe("items.3");
    for (const bad of ["values", "values.", "metadata.team", "thread_id", "valuesx.a", "values.a[-1]", "values.a[x]", "values.a[1.5]", "values.a[]", "values.a[0",
      "values..a", "values.a.", "values[0]", "", 5, null, {}]) {
      expect(() => fromLangGraphExtractPath(bad), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
  });

  it("keeps an alias named __proto__ as an own key, never dropping it", () => {
    const parse = (text: string) => JSON.parse(text);
    const only = new URLSearchParams(fromLangGraphThreadSearch({ extract: parse('{"__proto__":"values.a"}') })).get("extract")!;
    expect(Object.keys(parse(only))).toEqual(["__proto__"]);
    expect(parse(only).__proto__).toBe("a");
    const both = new URLSearchParams(fromLangGraphThreadSearch({ extract: parse('{"__proto__":"values.a","b":"values.c"}') })).get("extract")!;
    expect(Object.keys(parse(both)).sort()).toEqual(["__proto__", "b"]);
    const ctor = new URLSearchParams(fromLangGraphThreadSearch({ extract: { constructor: "values.a" } })).get("extract")!;
    expect(Object.keys(parse(ctor))).toEqual(["constructor"]);
  });

  it("applies Studio's path limits and index grammar after translation (422, never a forwarded 400)", () => {
    expect(fromLangGraphExtractPath(`values.${Array.from({ length: 32 }, () => "a").join(".")}`).split(".")).toHaveLength(32);
    expect(fromLangGraphExtractPath("values.a[0]")).toBe("a.0");
    expect(fromLangGraphExtractPath("values.a[123456789012345]")).toBe("a.123456789012345");
    for (const bad of [`values.${Array.from({ length: 33 }, () => "a").join(".")}`, `values.${"a".repeat(257)}`, "values.a[01]", "values.a[00]",
      "values.a[1234567890123456]", "values.a]", "values.a]b", "values.a[0]]", "values.a[b", "values.a[0][", "values.a[[0]"]) {
      expect(() => fromLangGraphExtractPath(bad), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
  });

  it("puts extract on the one Studio list query, and keeps empty extract a no-op", () => {
    const query = new URLSearchParams(fromLangGraphThreadSearch({ extract: { who: "values.input.name", first: "values.steps[0].nodeId" } }));
    expect(JSON.parse(query.get("extract")!)).toEqual({ who: "input.name", first: "steps.0.nodeId" });
    expect(fromLangGraphThreadSearch({ extract: {} })).toBe("");
    expect(fromLangGraphThreadSearch({ extract: null })).toBe("");
    const post = new URLSearchParams(fromLangGraphThreadSearch({ status: "interrupted", extract: { who: "values.input.name" } }));
    expect(post.get("limit")).toBe("200");
    expect(post.has("extract")).toBe(true);
    const aliases = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`a${index}`, "values.x"]));
    expect(() => fromLangGraphThreadSearch({ extract: aliases(10) })).not.toThrow();
    for (const bad of [aliases(11), { "bad alias": "values.x" }, { who: 5 }, { who: "metadata.team" }, { who: "values.x[-1]" }, "values.x", ["values.x"]]) {
      expect(() => fromLangGraphThreadSearch({ extract: bad }), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
    expect(() => fromLangGraphThreadSearch({ values: { a: 1 }, extract: { who: "values.x" } })).toThrow(LangGraphRequestError);
  });

  it("copies extracted onto a LangGraph thread only when Studio sent it", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const thread = { id: "t", metadata: {}, status: "idle", createdAt: at, updatedAt: at };
    expect(toLangGraphThread(thread as never)).not.toHaveProperty("extracted");
    expect(toLangGraphThread({ ...thread, extracted: { who: "Ada", missing: null } } as never))
      .toEqual({ thread_id: "t", created_at: at, updated_at: at, metadata: {}, status: "idle", extracted: { who: "Ada", missing: null } });
  });

  it("answers extracted from the thread's state, null where absent, and nothing without extract", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "ex" });
    const run = await call("POST", "/threads/ex/runs", { assistant_id: "greet", input: { name: "Ada" } });
    await call("GET", `/threads/ex/runs/${run.json.run_id}/join`);
    const state = (await call("GET", "/threads/ex/state")).json.values;
    const found = await call("POST", "/threads/search", { extract: { who: "values.input.name", missing: "values.nope", first: "values.steps[0]", node: "values.steps[0].nodeId" } });
    expect(found.status).toBe(200);
    expect(found.json[0].extracted).toEqual({ who: "Ada", missing: null, first: state.steps[0], node: "input" });
    const plain = await call("POST", "/threads/search", {});
    expect(plain.json[0]).not.toHaveProperty("extracted");
  });

  it("names the extract parameter in each refusal, with fixed text that never echoes the caller's input", () => {
    const aliases = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`a${index}`, "values.x"]));
    const reasonOf = (extract: unknown): string => {
      try { fromLangGraphThreadSearch({ extract }); } catch (error) { return (error as LangGraphRequestError).reason; }
      throw new Error(`extract ${JSON.stringify(extract)} was not refused`);
    };
    expect(reasonOf("values.x")).toBe("extract must be an object of aliases and values paths");
    expect(reasonOf(["values.x"])).toBe("extract must be an object of aliases and values paths");
    expect(reasonOf(aliases(11))).toBe("extract has too many aliases");
    expect(reasonOf({ "bad alias": "values.x" })).toBe("extract has an alias that is not allowed");
    expect(reasonOf({ who: 5 })).toBe("extract has a path that is not a values path");
    expect(reasonOf({ who: "metadata.team" })).toBe("extract has a path that is not a values path");
    expect(reasonOf({ who: "values.x[-1]" })).toBe("extract has a path that is not a values path");
    expect(reasonOf({ "secret-alias-zz": "values.secret-path-zz[-1]" })).not.toMatch(/secret/);
  });

  it("refuses bad extract with 422 and still pages a post-filtered status", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "ex2" });
    const refused = (extract: unknown) => call("POST", "/threads/search", { extract });
    for (const bad of [{ a: "metadata.team" }, { a: "values.x[-1]" }, { "bad alias": "values.x" }, { a: 5 },
      Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`a${index}`, "values.x"]))]) {
      expect((await refused(bad)).status, JSON.stringify(bad)).toBe(422);
    }
    const waiting = await call("POST", "/threads/search", { status: "interrupted", extract: { who: "values.input.name" } });
    expect(waiting).toMatchObject({ status: 200, json: [] });
  });

  it("scopes extract to the caller's own threads", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => { const key = headers['x-api-key']; const id = ({ 'alice-key': 'alice', 'bob-key': 'bob' })[key]; return id ? { kind: 'user', id } : undefined; },
        auth: { '*': request => {
          const user = request.principal.id;
          if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
          if (['getThread', 'listThreads'].includes(request.operationId)) return { allow: true, filter: { owner: user } };
          return { allow: true };
        } }
      };
    ` });
    const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" };
    await call("POST", "/threads", { thread_id: "ex-a" }, alice);
    const run = await call("POST", "/threads/ex-a/runs", { assistant_id: "greet", input: { name: "A" } }, alice);
    await call("GET", `/threads/ex-a/runs/${run.json.run_id}/join`, undefined, alice);
    expect((await call("POST", "/threads/search", { ids: ["ex-a"], extract: { who: "values.input.name" } }, bob)).json).toEqual([]);
    expect((await call("POST", "/threads/search", { ids: ["ex-a"], extract: { who: "values.input.name" } }, alice)).json[0].extracted).toEqual({ who: "A" });
  });
});

describe("history metadata and checkpoint filters", () => {
  const T = "lg-thread-1";
  it("maps each field as the two SDKs send it onto Studio's history body", () => {
    // Studio is asked for one row more than the client's limit: the mount may drop one Omega run marker (langgraphHistoryRows).
    expect(fromLangGraphHistory({ limit: 10, metadata: { run_id: "r1" } }, T)).toEqual({ body: { limit: 11, metadata: { run_id: "r1" } }, limit: 10 });
    expect(fromLangGraphHistory({ limit: 10, checkpoint: { checkpoint_id: "c1", checkpoint_ns: "" } }, T))
      .toEqual({ body: { limit: 1, checkpoint: { checkpoint_id: "c1", checkpoint_ns: "" } }, checkpointId: "c1" });
    expect(fromLangGraphHistory({ limit: 10, checkpoint: { thread_id: T, checkpoint_ns: "", checkpoint_id: "c1", checkpoint_map: {} } }, T).checkpointId).toBe("c1");
    expect(fromLangGraphHistory({ limit: 10, metadata: { k: null } }, T).body).toEqual({ limit: 11, metadata: { k: null } });
    for (const before of ["c0", { checkpoint_id: "c0" }, { configurable: { checkpoint_id: "c0" } }]) {
      expect(fromLangGraphHistory({ before }, T).body).toEqual({ before: "c0" });
    }
  });

  it("treats {} and null as no filter", () => {
    for (const value of [{}, { metadata: {} }, { metadata: null }, { checkpoint: null }, { checkpoint: {} },
      { checkpoint: { checkpoint_id: null, checkpoint_ns: "", checkpoint_map: {} } }]) {
      expect(fromLangGraphHistory(value, T), JSON.stringify(value)).toEqual({ body: {} });
    }
  });

  it("refuses what it cannot select exactly", () => {
    const id = { checkpoint_id: "c1" };
    for (const bad of [
      { checkpoint: { ...id, checkpoint_ns: "sub" } }, { checkpoint: { ...id, checkpoint_map: { a: "b" } } },
      { checkpoint: { ...id, thread_id: "other" } }, { checkpoint: { ...id, extra: 1 } }, { checkpoint: { checkpoint_id: 7 } },
      { checkpoint: "c1" }, { metadata: [] }, { metadata: "x" }, { metadata: 1 }, { before: "c0", checkpoint: id }
    ]) {
      expect(() => fromLangGraphHistory(bad, T), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
  });

  it("filters by metadata and selects one checkpoint exactly", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: T });
    const runs: string[] = [];
    for (const name of ["A", "B"]) {
      const run = await call("POST", `/threads/${T}/runs`, { assistant_id: "greet", input: { name } });
      runs.push(run.json.run_id);
      await call("GET", `/threads/${T}/runs/${run.json.run_id}/join`);
    }
    const all = await call("POST", `/threads/${T}/history`, { limit: 10 });
    expect(all.status).toBe(200);
    const filtered = await call("POST", `/threads/${T}/history`, { limit: 10, metadata: { run_id: runs[0] } });
    expect(filtered.status).toBe(200);
    expect(filtered.json.length).toBeGreaterThan(0);
    expect(filtered.json.length).toBeLessThan(all.json.length);
    for (const item of filtered.json) expect(item.metadata.run_id).toBe(runs[0]);
    expect((await call("POST", `/threads/${T}/history`, { limit: 10, metadata: { run_id: "none" } })).json).toEqual([]);

    const second = all.json[1];
    const selector = { checkpoint_id: second.checkpoint.checkpoint_id, checkpoint_ns: "" };
    expect((await call("POST", `/threads/${T}/history`, { limit: 10, checkpoint: selector })).json).toEqual([second]);
    expect((await call("POST", `/threads/${T}/history`, { checkpoint: selector, metadata: { run_id: "none" } })).json).toEqual([]);
    // The older item matching the filter is not the requested checkpoint: the answer is empty, not that item.
    const other = all.json.find((item: any) => item.metadata.run_id !== second.metadata.run_id);
    expect((await call("POST", `/threads/${T}/history`, { checkpoint: selector, metadata: { run_id: other.metadata.run_id } })).json).toEqual([]);
    // Rule 4 shipped: an unknown checkpoint id on a real thread is 200 [], an unknown thread is 404, before+checkpoint is 422.
    expect(await call("POST", `/threads/${T}/history`, { checkpoint: { checkpoint_id: "no-such" } })).toMatchObject({ status: 200, json: [] });
    expect((await call("POST", "/threads/no-such-thread/history", { checkpoint: selector })).status).toBe(404);
    expect(await call("POST", `/threads/${T}/history`, { before: selector.checkpoint_id, checkpoint: selector })).toMatchObject({ status: 422, json: { detail: "Invalid LangGraph request" } });
    expect((await call("POST", `/threads/${T}/history`, { metadata: [] })).status).toBe(422);
    // before keeps today's behaviour in all three forms.
    for (const before of [selector.checkpoint_id, { checkpoint_id: selector.checkpoint_id }, { configurable: { checkpoint_id: selector.checkpoint_id } }]) {
      const page = await call("POST", `/threads/${T}/history`, { limit: 10, before });
      expect(page.json).toEqual(all.json.slice(2));
    }
  });

  it("refuses a denied history read the same way whatever the body carries, and never reads another principal's thread", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => { const id = ({ 'alice-key': 'alice', 'bob-key': 'bob', 'carol-key': 'carol' })[headers['x-api-key']]; return id ? { kind: 'user', id } : undefined; },
        auth: { '*': request => {
          const user = request.principal.id;
          if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
          if (request.operationId === 'queryThreadHistory' && user === 'carol') return { allow: false, status: 403, reason: 'PRIVATE-POLICY-TEXT' };
          if (request.operationId === 'queryThreadHistory' && request.resourceContext?.metadata?.owner !== user) return { allow: false, status: 404, reason: 'not yours' };
          return { allow: true };
        } }
      };
    ` });
    const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" }, carol = { "x-api-key": "carol-key" };
    await call("POST", "/threads", { thread_id: "hist-a" }, alice);
    const run = await call("POST", "/threads/hist-a/runs", { assistant_id: "greet", input: { name: "A" } }, alice);
    await call("GET", `/threads/hist-a/runs/${run.json.run_id}/join`, undefined, alice);
    const items = (await call("POST", "/threads/hist-a/history", { limit: 10 }, alice)).json;
    const selector = { checkpoint_id: items[0].checkpoint.checkpoint_id, checkpoint_ns: "" };
    const plain = await call("POST", "/threads/hist-a/history", { limit: 10 }, carol);
    expect(plain.status).toBe(403);
    for (const body of [{ limit: 10, metadata: { run_id: run.json.run_id } }, { limit: 10, checkpoint: selector }, { limit: 10, metadata: { a: 1 }, checkpoint: selector }]) {
      const denied = await call("POST", "/threads/hist-a/history", body, carol);
      expect({ status: denied.status, json: denied.json }).toEqual({ status: plain.status, json: plain.json });
      expect(denied.text).not.toContain("PRIVATE-POLICY-TEXT");
    }
    const bobPlain = await call("POST", "/threads/hist-a/history", { limit: 10 }, bob);
    expect(bobPlain.status).toBe(404);
    for (const body of [{ checkpoint: selector }, { checkpoint: selector, metadata: { run_id: run.json.run_id } }]) {
      const answer = await call("POST", "/threads/hist-a/history", body, bob);
      expect({ status: answer.status, json: answer.json }).toEqual({ status: bobPlain.status, json: bobPlain.json });
      expect(answer.text).not.toContain(selector.checkpoint_id);
    }
  });
});

describe("run create and wait answers", () => {
  const policy = (rule: string) => `
    export const auth = {
      authenticate: ({ headers }) => { const key = headers['x-api-key'] ?? String(headers.authorization ?? '').replace(/^Bearer /, ''); return key === 'k' ? { kind: 'user', id: 'u' } : undefined; },
      auth: { '*': request => ${rule} }
    };
  `;
  const AUTH = policy("({ allow: true })");
  const DENY = policy("request.operationId === 'createThreadRun' ? { allow: false, status: 403, reason: 'no runs' } : { allow: true }");
  const location = (threadId: string, runId: string) => `/threads/${threadId}/runs/${runId}`;

  it("create answers pending with a Content-Location while the run is held in flight, and GET run is not rewritten", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "c5-hold" });
    const created = await call("POST", "/threads/c5-hold/runs", { assistant_id: "wait", input: { ms: 3000 } });
    expect(created.status).toBe(200);
    expect(created.json.status).toBe("pending");
    expect(created.headers.get("content-location")).toBe(location("c5-hold", created.json.run_id));
    const read = await call("GET", `/threads/c5-hold/runs/${created.json.run_id}`);
    expect(["running", "success"]).toContain(read.json.status);
    const listed = (await call("GET", "/threads/c5-hold/runs")).json.find((run: any) => run.run_id === created.json.run_id);
    expect(listed.status).toBe(read.json.status);
    await call("GET", `/threads/c5-hold/runs/${created.json.run_id}/join`);
  });

  it("stateless create answers the same header and pending status", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    const created = await call("POST", "/runs", { assistant_id: "wait", input: { ms: 2000 } });
    expect(created.status).toBe(200);
    expect(created.json.status).toBe("pending");
    expect(created.headers.get("content-location")).toBe(`/runs/${created.json.run_id}`);
  });

  it("wait answers the Content-Location of a run that GET run and the run list show", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "c5-wait" });
    const waited = await call("POST", "/threads/c5-wait/runs/wait", { assistant_id: "greet", input: { name: "W" } });
    expect(waited.status).toBe(200);
    const header = waited.headers.get("content-location") ?? "";
    const parsed = /^\/threads\/c5-wait\/runs\/([^/]+)$/.exec(header);
    expect(parsed).not.toBeNull();
    const runId = parsed![1]!;
    expect((await call("GET", `/threads/c5-wait/runs/${runId}`)).json).toMatchObject({ run_id: runId, status: "success" });
    expect((await call("GET", "/threads/c5-wait/runs")).json.map((run: any) => run.run_id)).toContain(runId);
  });

  it("the stream route and the shared helper use the same bytes", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "c5-stream" });
    const streamed = await call("POST", "/threads/c5-stream/runs/stream", { assistant_id: "greet", input: { name: "S" } });
    const id = /^\/threads\/c5-stream\/runs\/([^/]+)$/.exec(streamed.headers.get("content-location") ?? "")?.[1];
    expect(id).toBeDefined();
    expect(streamed.headers.get("content-location")).toBe(langgraphRunLocation("c5-stream", id!));
    expect(langgraphRunLocation(undefined, "r1")).toBe("/runs/r1");
    expect(langgraphRunLocation("a b", "r/1")).toBe("/threads/a%20b/runs/r%2F1");
  });

  it("exposes content-location to a cross-origin browser on create and wait", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "c5-cors" });
    for (const route of ["/threads/c5-cors/runs", "/threads/c5-cors/runs/wait"]) {
      const answer = await call("POST", route, { assistant_id: "greet", input: { name: "C" } }, { "x-api-key": TOKEN, origin: ORIGIN });
      expect(answer.status).toBe(200);
      expect((answer.headers.get("access-control-expose-headers") ?? "").toLowerCase()).toContain("content-location");
      expect(answer.headers.get("content-location")).not.toBeNull();
    }
  });

  it("refuses exactly as the Studio operation does, with a fixed detail and no Content-Location", { timeout: 120_000 }, async () => {
    for (const [policy, headers, expected] of [
      [AUTH, { "x-api-key": "wrong" }, 401], [AUTH, {}, 401], [DENY, { "x-api-key": "k" }, 403], [AUTH, { "x-api-key": "k", origin: "https://evil.example" }, 403]
    ] as const) {
      const { call } = await serve({ auth: policy });
      await call("POST", "/threads", { thread_id: "c5-ref" }, { "x-api-key": "k" });
      for (const route of ["/threads/c5-ref/runs", "/threads/c5-ref/runs/wait"]) {
        const answer = await call("POST", route, { assistant_id: "greet", input: { name: "R" } }, headers);
        expect({ route, status: answer.status, header: answer.headers.get("content-location") }).toEqual({ route, status: expected, header: null });
        expect(Object.keys(answer.json ?? {})).toEqual(["detail"]);
      }
      const studioHeaders = Object.hasOwn(headers, "x-api-key") ? { authorization: `Bearer ${headers["x-api-key"]}`, ...("origin" in headers ? { origin: headers.origin } : {}) } : {};
      const direct = await call("POST", "/studio/v1/threads/c5-ref/runs", { entry: "greet", input: { name: "R" } }, studioHeaders);
      expect(direct.status).toBe(expected);
    }
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "c5-404" });
    for (const route of ["/threads/c5-404/runs", "/threads/c5-404/runs/wait"]) {
      const answer = await call("POST", route, { assistant_id: "no-such", input: {} });
      expect({ status: answer.status, header: answer.headers.get("content-location") }).toEqual({ status: 422, header: null });
    }
  });

  it("maps a created run's Studio status to pending only for queued and running", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const run = (status: string, policy?: unknown) => ({ id: "r", threadId: "t", entryId: "e", status, createdAt: at, updatedAt: at, ...(policy === undefined ? {} : { policy }) }) as never;
    expect(["queued", "running", "succeeded", "failed"].map(status => (toLangGraphCreatedRun(run(status)) as any).status)).toEqual(["pending", "pending", "success", "error"]);
    expect((toLangGraphCreatedRun(run("cancelled", { cancellationReason: "studio_restart_queued" })) as any).status).toBe("error");
    expect((toLangGraphCreatedRun(run("waiting")) as any).status).toBe("interrupted");
    expect(["queued", "running", "succeeded", "failed"].map(status => (toLangGraphRun(run(status)) as any).status)).toEqual(["pending", "running", "success", "error"]);
    const { status: _created, ...createdRest } = toLangGraphCreatedRun(run("running")) as any;
    const { status: _plain, ...plainRest } = toLangGraphRun(run("running")) as any;
    expect(createdRest).toEqual(plainRest);
  });
});

describe("store item shape (reference: langgraph-api 0.18.4)", () => {
  // The reference answers `"score": null` on every searched item that no query ranked, and no `score` on get_item.
  it("STORE-SEARCH-SCORE-NULL: a search item always carries score (a number when ranked, else null); GET carries none", { timeout: 90_000 }, async () => {
    const { call } = await serve();
    expect((await call("PUT", "/store/items", { namespace: ["shape"], key: "a", value: { text: "alpha" } })).status).toBe(204);
    const plain = await call("POST", "/store/items/search", { namespace_prefix: ["shape"] });
    expect(plain.status, plain.text).toBe(200);
    expect(plain.json.items).toHaveLength(1);
    expect(plain.json.items[0]).toHaveProperty("score", null);
    const got = await call("GET", "/store/items?namespace=shape&key=a");
    expect(got.json).not.toHaveProperty("score");
  });
});
