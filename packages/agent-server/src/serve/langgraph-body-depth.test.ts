// The LangGraph-wire mount refuses an over-deep request body before parsing. Real startAgentServer on the serve fixture, raw HTTP.
import { gzipSync } from "node:zlib";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";

import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { fromLangGraphThreadSearch, langgraphThreadSearchPostFilter } from "./mounts/langgraph/translate.js";
import { assertJsonTextDepth, STUDIO_BODY_MAX_DEPTH } from "./mounts/langgraph/mount.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-depth-token-00000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-depth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const raw = async (method: string, route: string, text?: string, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-api-key": TOKEN, ...(text === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(text === undefined ? {} : { body: text }), signal: AbortSignal.timeout(20_000)
    });
    const body = await response.text();
    return { status: response.status, text: body };
  };
  return { raw, server };
}
const serveWithServer = serve;

const nest = (depth: number, open = "[", close = "]") => open.repeat(depth) + close.repeat(depth);
const deepObject = (depth: number) => `{"a":`.repeat(depth - 1) + "{}" + "}".repeat(depth - 1);

describe("assertJsonTextDepth", () => {
  it("counts nesting of arrays and objects on the text", () => {
    expect(STUDIO_BODY_MAX_DEPTH).toBe(512);
    expect(() => assertJsonTextDepth(nest(512))).not.toThrow();
    expect(() => assertJsonTextDepth(nest(513))).toThrow();
    expect(() => assertJsonTextDepth(deepObject(512))).not.toThrow();
    expect(() => assertJsonTextDepth(deepObject(513))).toThrow();
    expect(() => assertJsonTextDepth(nest(100_000))).toThrow();
  });
  it("ignores brackets inside strings, escaped quotes and backslashes included", () => {
    expect(() => assertJsonTextDepth(JSON.stringify({ a: "[".repeat(5000) }))).not.toThrow();
    expect(() => assertJsonTextDepth(JSON.stringify({ a: "\\\"" + "[".repeat(5000) }))).not.toThrow();
    expect(() => assertJsonTextDepth(JSON.stringify({ a: "\\" + "{".repeat(5000) }))).not.toThrow();
    // A string ending in a backslash pair closes at its quote, so brackets after it count.
    expect(() => assertJsonTextDepth(`{"a":"x\\\\"}${"[".repeat(600)}`)).toThrow();
    expect(() => assertJsonTextDepth(`["${"\\\"".repeat(100)}",${nest(513)}]`)).toThrow();
  });
  it("never echoes the text in its error", () => {
    try { assertJsonTextDepth(`{"secret-marker":${nest(600)}}`); } catch (error) { expect(String((error as Error).message)).not.toContain("secret-marker"); return; }
    throw new Error("expected a throw");
  });
});

describe("translators", () => {
  it("walk a deeply nested caller value without a RangeError", () => {
    let value: Record<string, unknown> = {};
    for (let index = 0; index < 200_000; index++) value = { a: value };
    expect(fromLangGraphThreadSearch({ values: value, limit: 1 })).toBe("limit=1");
    expect(langgraphThreadSearchPostFilter({ values: value })).toBeUndefined();
  });
});

describe("over-deep LangGraph bodies", () => {
  const deep = 5000;
  it("refuse with 422 and the fixed detail on every body-reading route, and forward nothing", { timeout: 90_000 }, async () => {
    const { raw } = await serve();
    expect((await raw("POST", "/threads", JSON.stringify({ thread_id: "ok-1" }))).status).toBe(200);
    const cases: Array<[string, string, string]> = [
      ["POST", "/threads", `{"thread_id":"deep-create","metadata":${nest(deep)}}`],
      ["POST", "/threads/search", `{"metadata":${nest(deep)}}`],
      ["POST", "/threads/search", `{"values":${nest(deep)}}`],
      ["POST", "/threads/search", `{"metadata":${deepObject(deep)}}`],
      ["PATCH", "/threads/ok-1", `{"metadata":${nest(deep)}}`],
      ["POST", "/threads/ok-1/history", `{"metadata":${nest(deep)}}`],
      ["POST", "/threads/ok-1/runs", `{"assistant_id":"greet","input":${nest(deep)}}`],
      ["POST", "/threads/ok-1/runs/wait", `{"assistant_id":"greet","input":${nest(deep)}}`],
      ["POST", "/threads/ok-1/runs/stream", `{"assistant_id":"greet","input":${nest(deep)}}`],
      ["POST", "/assistants/search", `{"metadata":${nest(deep)}}`],
      ["POST", "/runs/cancel", `{"thread_id":"ok-1","run_ids":${nest(deep)}}`]
    ];
    for (const [method, route, text] of cases) {
      const answer = await raw(method, route, text);
      expect(answer.status, `${method} ${route}`).toBe(422);
      expect(JSON.parse(answer.text)).toEqual({ detail: "Request body is nested too deeply" });
    }
    expect((await raw("GET", "/threads/deep-create")).status).toBe(404);
    const thread = JSON.parse((await raw("GET", "/threads/ok-1")).text);
    expect(thread.metadata ?? {}).toEqual({});
    expect((await raw("POST", "/threads/ok-1/runs/wait", `{"assistant_id":"greet","input":{"name":"Ada"}}`)).status).toBe(200);
  });

  it("accept a body at the depth limit", { timeout: 60_000 }, async () => {
    const { raw } = await serve();
    expect((await raw("POST", "/threads", JSON.stringify({ thread_id: "ok-2" }))).status).toBe(200);
    // A body at the limit passes the depth check (Studio may still judge its content, but never with a 422 detail from the mount or a 5xx).
    const accepted = await raw("POST", "/threads/search", `{"metadata":${deepObject(511)}}`);
    expect(accepted.status).toBeLessThan(500);
    expect(accepted.text).not.toContain("nested too deeply");
    expect((await raw("POST", "/threads", JSON.stringify({ thread_id: "ok-2b", metadata: { a: { b: [1] } } }))).status).toBe(200);
    expect((await raw("POST", "/threads/search", `{"metadata":${deepObject(512)}}`)).status).toBe(422);
  });

  it("ignore brackets inside strings and count the decoded text that is parsed", { timeout: 60_000 }, async () => {
    const { raw } = await serve();
    expect((await raw("POST", "/threads", JSON.stringify({ thread_id: "ok-3", metadata: { s: "[".repeat(9000) + "\\\"{".repeat(2000) } }))).status).toBe(200);
  });

  it("count a chunked body on the text that is parsed, and a compressed body never bypasses the limit", { timeout: 60_000 }, async () => {
    const { server } = await serveWithServer();
    const send = (headers: Record<string, string>, chunks: Buffer[]) => new Promise<number>((resolve, reject) => {
      const url = new URL(server.url);
      const req = httpRequest({ host: url.hostname, port: url.port, path: "/threads/search", method: "POST", headers: { "x-api-key": TOKEN, "content-type": "application/json", ...headers } },
        response => { response.resume(); response.once("end", () => resolve(response.statusCode ?? 0)); });
      req.once("error", reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
    const text = Buffer.from(`{"metadata":${nest(5000)}}`);
    const pieces = Array.from({ length: Math.ceil(text.length / 777) }, (_, index) => text.subarray(index * 777, (index + 1) * 777));
    expect(await send({ "transfer-encoding": "chunked" }, pieces)).toBe(422);
    expect(await send({ "content-encoding": "gzip" }, [gzipSync(text)])).toBe(422);
    expect(await send({ "content-encoding": "gzip" }, [gzipSync(Buffer.from("{}"))])).toBe(422);
  });
});

describe("body depth boundary on every body-reading route", () => {
  // Depth is the deepest count of simultaneously open arrays and objects in the body text; the outer object is depth 1.
  const wrap = (field: string, extra: string, depth: number) => `{${extra}"${field}":${field === "run_ids" ? nest(depth - 1) : deepObject(depth - 1)}}`;
  const routes: Array<[string, string, string, string]> = [
    ["POST", "/threads", "metadata", `"thread_id":"edge-create-DEPTH",`],
    ["POST", "/threads/search", "metadata", ""],
    ["POST", "/threads/search", "values", ""],
    ["PATCH", "/threads/edge-1", "metadata", ""],
    ["POST", "/threads/edge-1/history", "metadata", ""],
    ["POST", "/threads/edge-1/runs", "input", `"assistant_id":"greet",`],
    ["POST", "/threads/edge-1/runs/wait", "input", `"assistant_id":"greet",`],
    ["POST", "/threads/edge-1/runs/stream", "input", `"assistant_id":"greet",`],
    ["POST", "/assistants/search", "metadata", ""],
    ["POST", "/runs/cancel", "run_ids", `"thread_id":"edge-1",`]
  ];
  it("accepts depth exactly 512 and refuses depth 513 with a 422 that never echoes the body (depth = deepest open array/object count, outer object is 1)", { timeout: 180_000 }, async () => {
    const { raw } = await serve();
    expect((await raw("POST", "/threads", JSON.stringify({ thread_id: "edge-1" }))).status).toBe(200);
    for (const [method, route, field, extra] of routes) {
      const at = await raw(method, route, wrap(field, extra.replace("DEPTH", "512"), 512));
      expect(at.status, `${method} ${route} at depth 512`).toBeLessThan(500);
      // run_ids only takes a flat array of ids, so its depth-512 body is refused by field validation, not by the depth check.
      if (field === "run_ids") expect(() => assertJsonTextDepth(wrap(field, extra, 512))).not.toThrow();
      else expect(at.status, `${method} ${route} at depth 512`).not.toBe(422);
      const over = await raw(method, route, wrap(field, extra.replace("DEPTH", "513"), 513));
      expect(over.status, `${method} ${route} at depth 513`).toBe(422);
      expect(JSON.parse(over.text)).toEqual({ detail: "Request body is nested too deeply" });
      expect(over.text).not.toContain("edge-");
    }
  });
});
