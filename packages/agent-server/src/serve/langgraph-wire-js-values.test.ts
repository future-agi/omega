import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { startFrontServer } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const TOKEN = "synthetic-langgraph-js-wire-token-0000000000000000";
const INPUT = { messages: [{ role: "user", content: "hello" }] };
const OUTPUT = { count: 2, messages: [{ type: "human", content: "hello" }, { type: "ai", content: "hello back" }] };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  const starts: unknown[] = [];
  const upstream = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { text += chunk; });
    req.on("end", () => {
      const reply = (status: number, result: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      };
      const pathname = req.url?.split("?")[0];
      if (req.method === "GET" && pathname === "/studio/v1/entries/graph") {
        reply(200, { id: "graph", kind: "bridge", framework: "@langchain/langgraph", state: "native", label: "Graph" });
      } else if (req.method === "POST" && (pathname === "/studio/v1/runs" || pathname === "/studio/v1/threads/thread-one/runs")) {
        starts.push(JSON.parse(text));
        reply(200, { id: "run-one", entryId: "graph", threadId: pathname.includes("/threads/") ? "thread-one" : null, status: "succeeded" });
      } else if (req.method === "GET" && pathname === "/studio/v1/runs/run-one/state") {
        reply(200, { runId: "run-one", values: { agent: OUTPUT }, output: OUTPUT });
      } else if (req.method === "GET" && pathname === "/studio/v1/threads/thread-one/state") {
        reply(200, { runId: "run-one" });
      } else reply(404, {});
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: "synthetic-private-token" },
    origins: new ServeOriginPolicy([]), studioPage: false, env: {}, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => server.close(100));
  const call = async (pathname: string, extra: Record<string, unknown> = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${pathname}`, {
      method: "POST", headers: { "x-api-key": TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ assistant_id: "graph", input: INPUT, ...extra }), signal: AbortSignal.timeout(10_000)
    });
    return { status: response.status, json: await response.json() as unknown };
  };
  return { call, starts };
}

it.each(["/runs/wait", "/threads/thread-one/runs/wait"])("answers JavaScript graph channel values on %s", async pathname => {
  const { call, starts } = await serve();
  expect(await call(pathname)).toEqual({ status: 200, json: OUTPUT });
  expect(starts).toEqual([{ entry: "graph", input: INPUT, preset: null }]);
});

it("rejects Python run settings for a JavaScript graph", async () => {
  const { call, starts } = await serve();
  const pathname = "/threads/thread-one/runs/wait";
  expect((await call(pathname, { context: { key: "value" } })).status).toBe(422);
  expect((await call(pathname, { config: { configurable: { key: "value" } } })).status).toBe(422);
  expect(starts).toEqual([]);
});
