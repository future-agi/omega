// A LangGraph threads.create with `supersteps` (fi-security, pf3b drain P3): it seeds the thread it makes, so while the server drains
// or switches revisions the whole create is refused before the thread is made, as the direct Studio /seed route (seedThread) is.
// A create without supersteps is not a seed and keeps today's answer. The front runs over a fake Studio that holds the threads it is sent.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const TOKEN = "synthetic-thread-create-draining-token-000000000000";
const PRIVATE_TOKEN = "synthetic-thread-create-draining-private-0000000000";
const SUPERSTEPS = [{ updates: [{ values: { a: 1 }, as_node: "greeter" }] }];
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function front(extra: Partial<FrontServerOptions> = {}) {
  const drain = { on: false };
  const threads = new Map<string, Record<string, unknown>>();
  const seen: string[] = [];
  const upstream = createServer((req: IncomingMessage, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { text += chunk; });
    req.on("end", () => {
      const route = `${req.method} ${(req.url ?? "").split("?")[0]}`;
      seen.push(route);
      const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const missing = () => reply(404, { error: { code: "thread_not_found", message: "thread not found" } });
      if (route === "POST /studio/v1/threads") {
        const id = String((JSON.parse(text) as { threadId?: string }).threadId);
        const at = new Date(0).toISOString();
        const thread = { id, entryId: null, name: "", metadata: {}, status: "idle", runs: [], runCount: 0, lastRunId: null, lastRunStatus: null, createdAt: at, updatedAt: at };
        threads.set(id, thread);
        reply(201, thread);
        return;
      }
      const byId = /^GET \/studio\/v1\/threads\/([^/]+)$/.exec(route);
      if (byId !== null) { const thread = threads.get(decodeURIComponent(byId[1]!)); if (thread === undefined) missing(); else reply(200, thread); return; }
      missing();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE_TOKEN },
    origins: new ServeOriginPolicy([]), studioPage: false, env: {}, draining: () => drain.on,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...extra
  } as FrontServerOptions);
  cleanups.push(() => server.close(100));
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${route}`, {
      method, headers: { "x-api-key": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, retryAfter: response.headers.get("retry-after"), json };
  };
  return { call, drain, seen, threads };
}

describe("LangGraph threads.create with supersteps while the server drains or switches", () => {
  it("WIRE-THREAD-CREATE-SUPERSTEPS-DRAINING-503-NO-THREAD: a draining server refuses the whole create with 503 and makes no thread", async () => {
    const f = await front();
    f.drain.on = true;
    const refused = await f.call("POST", "/threads", { thread_id: "drained-seed", supersteps: SUPERSTEPS });
    // The answer a draining run start gets on this mount: LangGraph's {detail}, server_closing's fixed text, Retry-After 5.
    const runStart = await f.call("POST", "/runs", { assistant_id: "greet", input: {} });
    expect(runStart.status).toBe(503);
    expect(refused).toEqual(runStart);
    expect(Object.keys(refused.json)).toEqual(["detail"]);
    expect(f.seen).toEqual([]);
    f.drain.on = false;
    expect((await f.call("GET", "/threads/drained-seed")).status).toBe(404);
    expect(f.threads.size).toBe(0);
  });

  it("WIRE-THREAD-CREATE-SUPERSTEPS-DRAINING-503-NO-THREAD: (guard) a create without supersteps is not refused by the drain", async () => {
    const f = await front();
    f.drain.on = true;
    const created = await f.call("POST", "/threads", { thread_id: "drained-plain" });
    expect(created).toMatchObject({ status: 200, json: { thread_id: "drained-plain" } });
    f.drain.on = false;
    expect(await f.call("GET", "/threads/drained-plain")).toMatchObject({ status: 200, json: { thread_id: "drained-plain" } });
  });

  it("WIRE-THREAD-CREATE-SUPERSTEPS-DRAINING-503-NO-THREAD: (switching) a create with supersteps waits for an admission ticket, and makes no thread when the revision loses admission", async () => {
    const issued = { mode: "switching" as "switching" | "lost", calls: 0 };
    const admission = {
      issue: async () => { issued.calls += 1; if (issued.mode === "lost") throw new Error("lost admission"); return "switching"; },
      settle: async () => undefined
    };
    const f = await front({ admission } as Partial<FrontServerOptions>);
    const held = f.call("POST", "/threads", { thread_id: "switching-seed", supersteps: SUPERSTEPS });
    await sleep(400);
    expect(issued.calls).toBeGreaterThan(0); // held at the ticket loop, as a /seed is while a switch holds its barrier
    expect(f.seen).toEqual([]);
    issued.mode = "lost";
    const refused = await held;
    expect(refused.status).toBe(503);
    expect(refused.retryAfter).toBe("0");
    expect(Object.keys(refused.json)).toEqual(["detail"]);
    expect(f.seen).toEqual([]);
    expect((await f.call("GET", "/threads/switching-seed")).status).toBe(404);
    expect(f.threads.size).toBe(0);
  });

  it("WIRE-THREAD-CREATE-SUPERSTEPS-DRAINING-503-NO-THREAD: (ticket) a seeding create's granted admission ticket settles once on the mount's answer", async () => {
    const settled: Array<[string, boolean]> = [];
    const admission = { issue: async () => "ticket-seed-1", settle: async (ticket: string, accepted: boolean) => { settled.push([ticket, accepted]); } };
    const f = await front({ admission } as Partial<FrontServerOptions>);
    // The fake Studio thread has no entry, so the seed is not applied: 201 with the thread created, as langgraph-api answers.
    expect((await f.call("POST", "/threads", { thread_id: "ticketed-seed", supersteps: SUPERSTEPS })).status).toBe(201);
    await sleep(50);
    expect(settled).toEqual([["ticket-seed-1", true]]);
    // A create without supersteps takes no ticket.
    expect((await f.call("POST", "/threads", { thread_id: "ticketed-plain" })).status).toBe(200);
    await sleep(50);
    expect(settled).toEqual([["ticket-seed-1", true]]);
  });
});
