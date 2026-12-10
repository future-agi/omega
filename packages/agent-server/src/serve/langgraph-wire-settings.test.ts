// The LangGraph-wire run settings: a run body's `context` and `config.configurable` reach a Python
// LangGraph bridge entry as Studio's `metadata.context` / `metadata.configurable` (what the bridge hands the graph).
// Every other entry refuses them with 422, never silently. The rest of `config` is in langgraph-wire-config.test.ts.
// The mount runs against a scripted Studio upstream (it records what is forwarded); the real-server cases use the serve fixture.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { LANGGRAPH_ADMISSIONS, langgraphAdmission, langgraphDetail, langgraphMount } from "./mounts/langgraph/mount.js";
import { fromLangGraphRunBody, LANGGRAPH_INFO, LangGraphRequestError, matchLangGraphRoute } from "./mounts/langgraph/translate.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

describe("run settings in the translation table", () => {
  it("maps context and config.configurable into Studio's metadata.context and metadata.configurable", () => {
    expect(fromLangGraphRunBody({ assistant_id: "graph", input: { q: 1 }, metadata: { m: 1 }, context: { user: "ada" },
      config: { configurable: { model: "small" } } }, false)).toEqual({
      assistantId: "graph", settings: true,
      body: { input: { q: 1 }, metadata: { m: 1, context: { user: "ada" }, configurable: { model: "small" } } }
    });
    expect(fromLangGraphRunBody({ assistant_id: "graph", context: { a: 1 } }, false))
      .toEqual({ assistantId: "graph", settings: true, body: { input: null, metadata: { context: { a: 1 } } } });
    // Empty settings are what clients send by default: nothing is carried and no settings check is needed.
    expect(fromLangGraphRunBody({ assistant_id: "graph", config: { configurable: {}, tags: [] }, context: {} }, false))
      .toEqual({ assistantId: "graph", body: { input: null } });
  });

  it("still refuses what no prerequisite carries, and a setting that collides with the request's own metadata", () => {
    for (const bad of [
      { assistant_id: "graph", config: { configurable: { a: 1 }, tags: "x" } },
      { assistant_id: "graph", config: { configurable: [1] } },
      { assistant_id: "graph", config: [] },
      { assistant_id: "graph", config: { configurable: { a: 1 }, unknown: 1 } },
      { assistant_id: "graph", context: [1] },
      { assistant_id: "graph", context: "text" },
      { assistant_id: "graph", context: { a: 1 }, metadata: { context: { b: 2 } } },
      { assistant_id: "graph", config: { configurable: { a: 1 } }, metadata: { configurable: {} } }
    ]) {
      expect(() => fromLangGraphRunBody(bad, false), JSON.stringify(bad)).toThrow(LangGraphRequestError);
    }
  });

  it("says on /info which run settings it carries", () => {
    expect(LANGGRAPH_INFO.flags).toMatchObject({ run_context: true, run_configurable: true, run_recursion_limit: true });
  });
});

/** A scripted Studio upstream: entries `graph` (LangGraph bridge), `other` (another bridge), `greet` (workflow); presets `p-graph`, `p-greet`. */
async function scriptedStudio() {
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
        upstream: { host: "127.0.0.1", port, token: "inner-token" }, authorize: async () => undefined, authorizeAction: async () => undefined,
        draining: () => false, health: () => ({ status: 200, body: {} as never }), sendJson, sendError: (status) => sendJson(status, {})
      });
    })();
  });
  await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => front.close(resolve)));
  const call = async (body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/threads/t-1/runs`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)
    });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  };
  return { forwarded, call };
}

describe("run settings through the mount", () => {
  it("forwards context and configurable to a LangGraph bridge entry, directly or through its preset", async () => {
    const studio = await scriptedStudio();
    const direct = await studio.call({ assistant_id: "graph", input: {}, context: { user: "ada" }, config: { configurable: { model: "small" } } });
    expect(direct.status).toBe(200);
    expect(direct.json).toMatchObject({ run_id: "r-1", assistant_id: "graph" });
    expect(studio.forwarded[0]!.body).toEqual({ input: {}, metadata: { context: { user: "ada" }, configurable: { model: "small" } }, entry: "graph", preset: null });
    const preset = await studio.call({ assistant_id: "p-graph", context: { user: "lin" } });
    expect(preset.status).toBe(200);
    expect(studio.forwarded[1]!.body).toEqual({ input: null, metadata: { context: { user: "lin" } }, entry: "graph", preset: { id: "p-graph" } });
  });

  it("refuses them with a fixed 422 for any other entry and forwards nothing", async () => {
    const studio = await scriptedStudio();
    for (const assistant of ["greet", "other", "p-greet"]) {
      for (const settings of [{ context: { a: 1 } }, { config: { configurable: { a: 1 } } }]) {
        const answer = await studio.call({ assistant_id: assistant, ...settings });
        expect(answer, `${assistant} ${JSON.stringify(settings)}`).toEqual({ status: 422, json: { detail: "Unprocessable Entity" } });
      }
    }
    expect(studio.forwarded).toEqual([]);
    // Without settings the same assistants still run.
    expect((await studio.call({ assistant_id: "greet" })).status).toBe(200);
  });
});

describe("run settings on a real agent server", () => {
  it("refuses context on a workflow entry with LangGraph's fixed 422 and serves the /info flags", { timeout: 90_000 }, async () => {
    const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
    await mkdir(SCRATCH, { recursive: true });
    const dir = await mkdtemp(path.join(SCRATCH, "langgraph-wire-settings-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
    const token = "synthetic-langgraph-settings-token-000000000000000";
    const server = await startAgentServer({ projectPath: dir, port: 0, token, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
    cleanups.push(() => server.close());
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(server.url + route, { method, headers: { "x-api-key": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
      return { status: response.status, json: await response.json() as Record<string, unknown> };
    };
    expect((await call("GET", "/info")).json.flags).toMatchObject({ run_context: true, run_configurable: true, run_recursion_limit: true });
    const thread = await call("POST", "/threads", {});
    const id = thread.json.thread_id as string;
    expect(await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" }, context: { a: 1 } }))
      .toEqual({ status: 422, json: { detail: "Unprocessable Entity" } });
    expect(await call("POST", `/threads/${id}/runs/wait`, { assistant_id: "greet", input: { name: "Ada" }, config: { configurable: { a: 1 } } }))
      .toEqual({ status: 422, json: { detail: "Unprocessable Entity" } });
    expect((await call("GET", `/threads/${id}/runs`)).json).toEqual([]);
  });
});
