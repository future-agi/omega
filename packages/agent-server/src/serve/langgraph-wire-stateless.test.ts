// The LangGraph-wire mount, slice 5: stateless runs (POST /runs, /runs/wait, /runs/stream, /runs/batch), raw HTTP shaped as
// langgraph_sdk 0.4.14 / @langchain/langgraph-sdk send them, against a real startAgentServer on the serve fixture.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findOperation } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { fromLangGraphBatchBody, fromLangGraphRunBody, LANGGRAPH_INFO, LANGGRAPH_ROUTES, LangGraphRequestError, matchLangGraphRoute } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(extra: { auth?: string } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-stateless-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (extra.auth !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }
    ], auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), extra.auth);
  }
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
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
  return { server, call };
}

function frames(text: string): Array<{ event: string; data: unknown }> {
  return text.split("\n\n").filter(block => block.trim() !== "" && !block.startsWith(":")).map(block => {
    const lines = block.split("\n");
    const field = (name: string) => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
    return { event: field("event") ?? "message", data: JSON.parse(field("data") ?? "null") };
  });
}

describe("stateless run translation", () => {
  it("allowlists the four stateless routes, each mapped to an existing serve action", () => {
    const wanted: Array<[string, string, string]> = [
      ["/runs", "createRun", "/studio/v1/runs"], ["/runs/wait", "createRun", "/studio/v1/runs"],
      ["/runs/stream", "createRunStream", "/studio/v1/runs/stream"], ["/runs/batch", "createRunBatch", "/studio/v1/runs/batch"]
    ];
    for (const [pattern, operationId, studioPath] of wanted) {
      const found = LANGGRAPH_ROUTES.find(route => route.method === "POST" && route.pattern === pattern);
      expect(found, pattern).toMatchObject({ operationId, studioMethod: "POST", studioPath });
      expect(serveActionOf(operationId), operationId).toBeDefined();
      expect(findOperation("post", studioPath)?.operationId, pattern).toBe(operationId);
      expect(matchLangGraphRoute("POST", pattern)?.route).toBe(found);
    }
    expect(matchLangGraphRoute("GET", "/runs")).toBeUndefined();
    expect(matchLangGraphRoute("POST", "/runs/other")).toBeUndefined();
  });

  it("maps on_completion: delete and absent are today's behaviour, keep asks to keep the thread", () => {
    expect(fromLangGraphRunBody({ assistant_id: "greet", on_completion: "delete" }, false, undefined, true).body).toEqual({ input: null });
    expect(fromLangGraphRunBody({ assistant_id: "greet" }, false, undefined, true).body).toEqual({ input: null });
    expect(fromLangGraphRunBody({ assistant_id: "greet", input: { x: 1 }, on_completion: "keep" }, true, undefined, true).body).toEqual({ input: { x: 1 }, onCompletion: "keep" });
    expect(() => fromLangGraphRunBody({ assistant_id: "greet", on_completion: "other" }, false, undefined, true)).toThrow(LangGraphRequestError);
    // A thread run has no on_completion.
    expect(() => fromLangGraphRunBody({ assistant_id: "greet", on_completion: "delete" }, false)).toThrow(LangGraphRequestError);
  });

  it("translates a batch of 1 to 100 run bodies and refuses anything else", () => {
    const batch = fromLangGraphBatchBody([{ assistant_id: "a", input: { x: 1 } }, { assistant_id: "b", on_completion: "delete" }]);
    expect(batch.assistantIds).toEqual(["a", "b"]);
    expect(batch.runs).toEqual([{ input: { x: 1 } }, { input: null }]);
    expect(fromLangGraphBatchBody([{ assistant_id: "a", on_completion: "keep" }, { assistant_id: "b" }]).runs).toEqual([{ input: null, onCompletion: "keep" }, { input: null }]);
    for (const bad of [[], {}, null, "x", [{}], [{ assistant_id: "a", on_completion: "other" }], Array.from({ length: 101 }, () => ({ assistant_id: "a" }))]) {
      expect(() => fromLangGraphBatchBody(bad), JSON.stringify(bad).slice(0, 40)).toThrow(LangGraphRequestError);
    }
  });

  it("accepts the if_not_exists an unmodified RemoteGraph always sends on a stateless run, and carries nothing from it", () => {
    for (const ifNotExists of ["create", "reject"]) {
      expect(fromLangGraphRunBody({ assistant_id: "greet", if_not_exists: ifNotExists }, false, undefined, true).body).toEqual({ input: null });
    }
    expect(() => fromLangGraphRunBody({ assistant_id: "greet", if_not_exists: "other" }, false, undefined, true)).toThrow(LangGraphRequestError);
    // A thread run still carries it.
    expect(fromLangGraphRunBody({ assistant_id: "greet", if_not_exists: "create" }, false).body).toEqual({ input: null, ifNotExists: "create" });
  });

  it("no longer lists on_completion keep as unsupported in /info", () => {
    expect((LANGGRAPH_INFO as { unsupported?: readonly string[] }).unsupported).not.toContain("on_completion:keep");
  });
});

describe("stateless runs on a real agent server", () => {
  it("serves /runs, /runs/wait, /runs/stream and /runs/batch as the SDKs send them", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const started = await call("POST", "/runs", { assistant_id: "greet", input: { name: "Ada" }, on_completion: "delete" });
    expect(started.status).toBe(200);
    expect(started.json).toMatchObject({ assistant_id: "greet" });
    expect(typeof started.json.run_id).toBe("string");
    expect(["pending", "running", "success"]).toContain(started.json.status);

    const waited = await call("POST", "/runs/wait", { assistant_id: "greet", input: { name: "Bo" } });
    expect(waited.status).toBe(200);
    // What an unmodified RemoteGraph sends on every run: an empty configurable and if_not_exists "create".
    const sdk = await call("POST", "/runs/wait", { assistant_id: "greet", input: { name: "Di" }, config: { configurable: {} }, if_not_exists: "create", stream_mode: ["values", "updates"], stream_subgraphs: false, stream_resumable: false });
    expect(sdk.status, sdk.text).toBe(200);
    expect(JSON.stringify(sdk.json)).toContain("Hello");
    expect(JSON.stringify(waited.json)).toContain("Hello");

    const streamed = await call("POST", "/runs/stream", { assistant_id: "greet", input: { name: "Cy" }, stream_mode: ["values", "updates"] });
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get("content-type")).toContain("text/event-stream");
    const events = frames(streamed.text);
    expect(events[0]).toMatchObject({ event: "metadata" });
    expect(typeof (events[0]!.data as { run_id: string }).run_id).toBe("string");
    expect((events[0]!.data as { thread_id?: string }).thread_id).toBeUndefined();
    expect(events.map(frame => frame.event).filter(name => name === "values" || name === "updates").length).toBeGreaterThan(1);
    expect(events.map(frame => frame.event)).not.toContain("end");

    const batch = await call("POST", "/runs/batch", [
      { assistant_id: "greet", input: { name: "One" } }, { assistant_id: "greet", input: { name: "Two" } }
    ]);
    expect(batch.status).toBe(200);
    expect(batch.json).toHaveLength(2);
    expect(new Set(batch.json.map((run: any) => run.run_id)).size).toBe(2);
    expect(batch.json.every((run: any) => run.assistant_id === "greet")).toBe(true);

    // A stateless run creates no thread.
    expect((await call("POST", "/threads/search", {})).json).toEqual([]);
  });

  it("refuses an unknown on_completion, an unknown assistant (422, as langgraph dev) and a malformed batch with the fixed {detail}", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    for (const route of ["/runs", "/runs/wait", "/runs/stream"]) {
      expect(await call("POST", route, { assistant_id: "greet", on_completion: "other" }), route).toMatchObject({ status: 422, json: { detail: "Invalid LangGraph request" } });
      expect(await call("POST", route, { assistant_id: "no-such" }), route).toMatchObject({ status: 422, json: { detail: "Invalid assistant: must be a valid assistant UUID or a registered graph" } });
    }
    expect(await call("POST", "/runs/batch", [])).toMatchObject({ status: 422, json: { detail: "Invalid LangGraph request" } });
    expect(await call("POST", "/runs/batch", [{ assistant_id: "greet" }, { assistant_id: "no-such" }])).toMatchObject({ status: 422, json: { detail: "Invalid assistant: must be a valid assistant UUID or a registered graph" } });
    expect((await call("GET", "/runs")).status).toBe(404);
  });

  it("on_completion keep leaves a thread the caller can read, on every stateless start", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    const waited = await call("POST", "/runs/wait", { assistant_id: "greet", input: { name: "Ada" }, on_completion: "keep" });
    expect(waited.status, waited.text).toBe(200);
    expect(JSON.stringify(waited.json)).toContain("Hello");
    const location = /^\/threads\/([^/]+)\/runs\/([^/]+)$/.exec(waited.headers.get("content-location") ?? "");
    expect(location, "content-location names the kept thread and run").not.toBeNull();
    const [, waitedThread, waitedRun] = location!;
    expect(await call("GET", `/threads/${waitedThread}`)).toMatchObject({ status: 200, json: { thread_id: waitedThread } });
    expect(await call("GET", `/threads/${waitedThread}/runs/${waitedRun}`)).toMatchObject({ status: 200, json: { run_id: waitedRun, thread_id: waitedThread } });
    expect(JSON.stringify((await call("GET", `/threads/${waitedThread}/state`)).json)).toContain("Hello");
    expect(((await call("POST", `/threads/${waitedThread}/history`, {})).json as unknown[]).length).toBeGreaterThan(0);

    const streamed = await call("POST", "/runs/stream", { assistant_id: "greet", input: { name: "Bo" }, on_completion: "keep", stream_mode: ["values"] });
    expect(streamed.status, streamed.text).toBe(200);
    const metadata = frames(streamed.text)[0]!;
    expect(metadata.event).toBe("metadata");
    const streamedThread = (metadata.data as { thread_id?: string }).thread_id;
    expect(typeof streamedThread).toBe("string");
    expect(await call("GET", `/threads/${streamedThread}`)).toMatchObject({ status: 200 });

    const started = await call("POST", "/runs", { assistant_id: "greet", input: { name: "Cy" }, on_completion: "keep" });
    expect(started.status, started.text).toBe(200);
    expect(typeof started.json.thread_id).toBe("string");
    expect(await call("GET", `/threads/${started.json.thread_id}`)).toMatchObject({ status: 200 });

    const batch = await call("POST", "/runs/batch", [
      { assistant_id: "greet", input: { name: "One" }, on_completion: "keep" }, { assistant_id: "greet", input: { name: "Two" } }
    ]);
    expect(batch.status, batch.text).toBe(200);
    expect(typeof batch.json[0].thread_id).toBe("string");
    expect(batch.json[1].thread_id ?? null).toBeNull();

    // Four kept threads, no other: the unkept batch item and "delete" leave none.
    await call("POST", "/runs/wait", { assistant_id: "greet", input: { name: "Di" }, on_completion: "delete" });
    const threads = (await call("POST", "/threads/search", { limit: 100 })).json as Array<{ thread_id: string }>;
    expect(new Set(threads.map(thread => thread.thread_id)).size).toBe(4);
    expect(threads.map(thread => thread.thread_id)).toEqual(expect.arrayContaining([waitedThread, streamedThread, started.json.thread_id, batch.json[0].thread_id]));
  });

  it("decides a keep as a thread create: threads:create denied refuses it with 403, creates nothing, and stamps what it keeps", { timeout: 120_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => typeof headers['x-api-key'] === 'string' ? { kind: 'user', id: headers['x-api-key'] } : undefined,
        auth: {
          'threads:create': request => request.principal.id === 'runner'
            ? { allow: false, status: 403, reason: 'PRIVATE no thread creation' } : { allow: true, metadata: { owner: request.principal.id } },
          'threads:read': request => ({ allow: true, filter: { owner: request.principal.id } }),
          '*': () => ({ allow: true })
        }
      };
    ` });
    const runner = { "x-api-key": "runner" }, alice = { "x-api-key": "alice" };
    for (const route of ["/runs", "/runs/wait", "/runs/stream"]) {
      const denied = await call("POST", route, { assistant_id: "greet", input: { name: "Ada" }, on_completion: "keep" }, runner);
      expect(denied, route).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
      expect(denied.text).not.toContain("PRIVATE");
      expect((await call("POST", route, { assistant_id: "greet", input: { name: "Ada" } }, runner)).status, `${route} without keep`).toBe(200);
    }
    expect(await call("POST", "/runs/batch", [{ assistant_id: "greet", on_completion: "keep" }], runner)).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
    expect((await call("POST", "/threads/search", {}, alice)).json).toEqual([]);
    const kept = await call("POST", "/runs", { assistant_id: "greet", input: { name: "Ada" }, on_completion: "keep" }, alice);
    expect(kept.status, kept.text).toBe(200);
    expect(await call("GET", `/threads/${kept.json.thread_id}`, undefined, alice)).toMatchObject({ status: 200, json: { metadata: { owner: "alice" } } });
    expect((await call("GET", `/threads/${kept.json.thread_id}`, undefined, runner)).status).toBe(404);
  });

  it("refuses a dispatch credential on every stateless route", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    for (const [route, body] of [["/runs", { assistant_id: "greet" }], ["/runs/wait", { assistant_id: "greet" }], ["/runs/stream", { assistant_id: "greet" }],
      ["/runs/batch", [{ assistant_id: "greet" }]]] as const) {
      for (const headers of [{ authorization: "Bearer omega-dispatch.v1.abc.def" }, { "x-api-key": "omega-dispatch.v1.abc.def" }]) {
        expect(await call("POST", route, body, headers), route).toMatchObject({ status: 401, json: { detail: "Unauthorized" } });
      }
    }
  });

  it("answers 403 {detail} when the policy denies runs:create, and never starts the run", { timeout: 60_000 }, async () => {
    const { call } = await serve({ auth: `
      export const auth = {
        authenticate: ({ headers }) => headers['x-api-key'] === 'k' ? { kind: 'user', id: 'u' } : undefined,
        auth: { '*': request => ['createRun', 'createRunStream', 'createRunBatch'].includes(request.operationId)
          ? { allow: false, status: 403, reason: 'PRIVATE policy text' } : { allow: true } }
      };
    ` });
    const headers = { "x-api-key": "k" };
    for (const [route, body] of [["/runs", { assistant_id: "greet" }], ["/runs/wait", { assistant_id: "greet" }], ["/runs/stream", { assistant_id: "greet" }],
      ["/runs/batch", [{ assistant_id: "greet" }]]] as const) {
      const answer = await call("POST", route, body, headers);
      expect(answer, route).toMatchObject({ status: 403, json: { detail: "Forbidden" } });
      expect(answer.text).not.toContain("PRIVATE");
    }
  });
});
