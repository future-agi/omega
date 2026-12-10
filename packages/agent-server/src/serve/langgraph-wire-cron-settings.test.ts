// The LangGraph-wire cron settings: a cron body's `context` and `config.configurable` reach a Python LangGraph bridge entry's
// firings (Studio's cron `context` and `config`); any other entry refuses them with 422, on create and on update. The mount
// runs against a scripted Studio upstream and a scripted crons mount that records what it is handed.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LANGGRAPH_ADMISSIONS, langgraphAdmission, langgraphDetail, langgraphMount } from "./mounts/langgraph/mount.js";
import { matchLangGraphRoute } from "./mounts/langgraph/translate.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const at = "2026-01-01T00:00:00.000Z";

async function scripted() {
  const forwarded: Array<{ method: string; path: string; body: unknown }> = [];
  const entries: Record<string, unknown> = {
    graph: { id: "graph", kind: "bridge", framework: "langgraph", label: "Graph" },
    other: { id: "other", kind: "bridge", framework: "openai-agents", label: "Other" },
    greet: { id: "greet", kind: "workflow", label: "Greet" }
  };
  const presets: Record<string, unknown> = {
    "p-graph": { id: "p-graph", entryId: "graph", name: "P", description: null, activeVersion: 1, createdAt: at, updatedAt: at },
    "p-greet": { id: "p-greet", entryId: "greet", name: "Q", description: null, activeVersion: 1, createdAt: at, updatedAt: at }
  };
  const crons: Record<string, string> = { "c-graph": "graph", "c-greet": "greet", "c-other": "other" };
  const upstream = createServer((req, res) => {
    const url = req.url ?? "";
    const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const entry = /^\/studio\/v1\/entries\/([^/?]+)$/.exec(url), preset = /^\/studio\/v1\/presets\/([^/?]+)$/.exec(url);
    if (entry !== null) { const value = entries[decodeURIComponent(entry[1]!)]; json(value === undefined ? 404 : 200, value ?? {}); return; }
    if (preset !== null) { const value = presets[decodeURIComponent(preset[1]!)]; json(value === undefined ? 404 : 200, value ?? {}); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
  const port = (upstream.address() as AddressInfo).port;
  const cronsMount = {
    name: "crons",
    matches: () => true,
    handle: async (context: any) => {
      const parts: Buffer[] = [];
      for await (const chunk of context.req) parts.push(chunk as Buffer);
      const text = Buffer.concat(parts).toString("utf8");
      const read = /^\/studio\/v1\/crons\/([^/?]+)$/.exec(context.pathname);
      if (context.method === "GET" && read !== null) {
        const id = decodeURIComponent(read[1]!), entry = crons[id];
        if (entry === undefined) { context.sendError(404, "not-found", "Not found."); return; }
        context.sendJson(200, { id, schedule: "@daily", entry, threadId: null, paused: false, nextRunAt: null });
        return;
      }
      forwarded.push({ method: context.method, path: context.pathname, body: text === "" ? undefined : JSON.parse(text) });
      context.sendJson(200, { id: "c-new", schedule: "@daily", entry: "graph", threadId: null, paused: false, nextRunAt: null, createdAt: at });
    }
  };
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
      if (typeof admitted === "number") { sendJson(admitted, langgraphDetail(admitted)); return; }
      LANGGRAPH_ADMISSIONS.set(req, admitted);
      await langgraphMount.handle({
        req, res, method: req.method ?? "GET", pathname: url.pathname, studioPage: false, cors: {}, tokenAccepted: true,
        upstream: { host: "127.0.0.1", port, token: "inner-token" }, authorize: async () => undefined, authorizeAction: async () => undefined,
        mounts: [cronsMount], draining: () => false, health: () => ({ status: 200, body: {} as never }), sendJson, sendError: (status: number) => sendJson(status, {})
      } as never);
    })();
  });
  await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => front.close(resolve)));
  const call = async (method: string, route: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}${route}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)
    });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  };
  return { forwarded, call };
}

describe("cron settings through the mount", () => {
  it("forwards a cron's context and configurable to a LangGraph bridge entry, directly or through its preset", async () => {
    const studio = await scripted();
    const direct = await studio.call("POST", "/runs/crons", { assistant_id: "graph", schedule: "@daily", input: {}, context: { user: "ada" }, config: { configurable: { model: "small" } }, end_time: "2030-01-01T00:00:00Z", enabled: false });
    expect(direct.status).toBe(200);
    expect(studio.forwarded[0]!.body).toEqual({ schedule: "@daily", input: {}, context: { user: "ada" }, config: { configurable: { model: "small" } }, endTime: "2030-01-01T00:00:00Z", paused: true, entry: "graph", preset: null });
    const preset = await studio.call("POST", "/runs/crons", { assistant_id: "p-graph", schedule: "@daily", context: { user: "lin" } });
    expect(preset.status).toBe(200);
    expect(studio.forwarded[1]!.body).toMatchObject({ context: { user: "lin" }, entry: "graph", preset: { id: "p-graph" } });
  });

  it("refuses them with a fixed 422 for any other entry, on create and on update, and forwards nothing", async () => {
    const studio = await scripted();
    for (const assistant of ["greet", "other", "p-greet"]) {
      for (const settings of [{ context: { a: 1 } }, { config: { configurable: { a: 1 } } }]) {
        const refused = await studio.call("POST", "/runs/crons", { assistant_id: assistant, schedule: "@daily", ...settings });
        expect(refused.status, assistant).toBe(422);
        expect(refused.json).toEqual({ detail: "Unprocessable Entity" });
      }
    }
    for (const cron of ["c-greet", "c-other"]) {
      const refused = await studio.call("PATCH", `/runs/crons/${cron}`, { context: { a: 1 } });
      expect(refused.status, cron).toBe(422);
      expect(refused.json).toEqual({ detail: "Unprocessable Entity" });
    }
    expect(studio.forwarded).toEqual([]);
  });

  it("forwards an update's context and configurable for a bridge cron, and an update without them to any cron", async () => {
    const studio = await scripted();
    expect((await studio.call("PATCH", "/runs/crons/c-graph", { context: { a: 1 }, config: { configurable: { b: 2 } } })).status).toBe(200);
    expect(studio.forwarded[0]).toMatchObject({ method: "PATCH", body: { context: { a: 1 }, config: { configurable: { b: 2 } } } });
    expect((await studio.call("PATCH", "/runs/crons/c-greet", { enabled: false, end_time: "2030-01-01T00:00:00Z" })).status).toBe(200);
    expect(studio.forwarded[1]!.body).toEqual({ paused: true, endTime: "2030-01-01T00:00:00Z" });
    expect((await studio.call("PATCH", "/runs/crons/missing", { context: { a: 1 } })).status).toBe(404);
  });
});
