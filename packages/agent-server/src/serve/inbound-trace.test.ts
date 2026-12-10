import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioClient } from "@omega/studio-protocol/client";
import type { StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT = "00f067aa0ba902b7";
const STATE = "rojo=1,congo=2";
const TRACE_B = "11111111111111111111111111111111";
const PARENT_B = "2222222222222222";
const HEADER = `00-${TRACE}-${PARENT}-01`;
const TOKEN = Buffer.alloc(32, 47).toString("base64url");
type Span = {
  traceId: string; spanId: string; parentSpanId?: string; traceState?: string; name: string;
  attributes: Array<{ key: string; value: { stringValue?: string } }>;
};
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-inbound-trace-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // A real worker loads these keyless workflows from disk. The test does not replace its runner or exporter.
  const core = new URL("../../../core/dist/index.js", import.meta.url).href;
  const testing = new URL("../../../core/dist/testing.js", import.meta.url).href;
  await writeFile(path.join(root, "entry.mjs"), `
    import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from ${JSON.stringify(core)};
    import { functionModel } from ${JSON.stringify(testing)};
    const probe = tool({ name: "trace_probe", description: "Keyless trace fixture", inputSchema: {},
      execute: async () => { await new Promise(resolve => setTimeout(resolve, 200)); return { fixture: "trace_probe" }; } });
    const model = functionModel({ id: "trace_fixture", respond: () => "fixture answer" });
    const assistant = agent({ id: "trace_agent", name: "Trace agent", instructions: "Answer.", model: model.id, memory: false });
    export const tools = defineWorkflow({ id: "tools", name: "Tools", steps: [inputStep("input"), toolStep("probe", probe), outputStep("final")] });
    export const agents = defineWorkflow({ id: "agents", name: "Agents", steps: [inputStep("input"), agentStep("agent", assistant), outputStep("final")] });
    export const app = createOmega({ providers: [model] });
  `);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "inbound-trace", entries: [
    { id: "tools", kind: "workflow", module: "./entry.mjs", export: "tools", label: "Tools" },
    { id: "agents", kind: "workflow", module: "./entry.mjs", export: "agents", label: "Agents" }
  ] }));
  const posts: Envelope[] = [];
  const collectorErrors: unknown[] = [];
  const collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        if (req.method !== "POST" || req.url !== "/v1/traces") throw new Error("Unexpected collector request");
        posts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Envelope);
        res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
      } catch (error) { collectorErrors.push(error); res.writeHead(400); res.end(); }
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { collector.closeAllConnections(); collector.close(() => resolve()); }));
  const port = (collector.address() as AddressInfo).port;
  const handle = await startAgentServer({
    projectPath: root, port: 0, token: TOKEN, storePath: path.join(root, "studio.sqlite"),
    env: { ...process.env, OMEGA_TRACE_EXPORT_MODE: undefined, OMEGA_FI_TRACING: "off", OMEGA_TRACE_FILE: "",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
      OTEL_EXPORTER_OTLP_ENDPOINT: "", OTEL_EXPORTER_OTLP_HEADERS: "", OTEL_TRACES_SAMPLER_ARG: "1", OMEGA_OTEL_FLUSH_MS: "100" }
  });
  cleanups.push(async () => { await handle.close(); });
  expect(handle.worker.info()).toMatchObject({ state: "ready" });
  const client = new StudioClient({ baseUrl: handle.url, token: TOKEN });
  const spans = () => posts.flatMap((r) => r.resourceSpans.flatMap((s) => s.scopeSpans.flatMap((scope) => scope.spans)));
  const waitForSpans = async (count = 1) => {
    await expect.poll(() => spans().filter((s) => s.name === "execute_tool trace_probe" || s.name === "invoke_agent trace_agent").length,
      { timeout: 10_000 }).toBe(count);
    expect(collectorErrors).toEqual([]);
    return spans();
  };
  const post = (pathname: string, payload: unknown, headers: Record<string, string | string[]> = {}) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      // node:http sends array entries as repeated headers, exercising duplicate traceparent at the actual front proxy.
      const req = request(`${handle.url}${pathname}`, { method: "POST", agent: false,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () => {
          try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown }); }
          catch (error) { reject(error); }
        });
      });
      req.once("error", reject);
      req.end(JSON.stringify(payload));
    });
  const send = async (headers: Record<string, string | string[]> = {}, body: Record<string, unknown> = {}, pathname = "/studio/v1/runs") => {
    const reply = await post(pathname, { entry: "tools", input: {}, ...body }, headers);
    return { status: reply.status, run: reply.body as StudioRunView };
  };
  // The A2A and MCP mounts start the run through their own upstream Studio client.
  const viaMount = (mount: "a2a" | "mcp", headers: Record<string, string | string[]> = {}) => mount === "a2a"
    ? post("/a2a/tools", { jsonrpc: "2.0", id: 1, method: "message/send", params: { configuration: { blocking: true },
      message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "data", data: {} }] } } }, headers)
    : post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tools", arguments: { input: {} } } },
      { accept: "application/json, text/event-stream", ...headers });
  return { send, viaMount, client, waitForSpans, spans };
}

function joins(spans: Span[], traceId = TRACE, parentSpanId = PARENT, traceState: string | null = STATE) {
  expect(spans.length).toBeGreaterThan(0);
  expect(spans.every((s) => s.traceId === traceId)).toBe(true);
  const localIds = new Set(spans.map((s) => s.spanId));
  const top = spans.filter((s) => s.parentSpanId === undefined || !localIds.has(s.parentSpanId));
  expect(top.length).toBeGreaterThan(0);
  for (const span of top) {
    expect(span.parentSpanId).toBe(parentSpanId);
    if (traceState === null) expect(span).not.toHaveProperty("traceState");
    else expect(span.traceState).toBe(traceState);
  }
}

describe("native served inbound W3C context through the real worker and OTLP collector", () => {
  it("joins a stateless tool-only run to the caller on the wire", async () => {
    const f = await serve();
    const reply = await f.send({ traceparent: HEADER, tracestate: STATE });
    expect(reply.status).toBe(200); expect(reply.run.status).toBe("succeeded");
    joins(await f.waitForSpans());
  });

  it("joins a thread tool-only run to the caller on the wire", async () => {
    const f = await serve();
    const thread = await f.client.createThread({ entryId: "tools" });
    const reply = await f.send({ traceparent: HEADER, tracestate: STATE }, {}, `/studio/v1/threads/${thread.id}/runs`);
    expect(reply.status).toBe(200); expect(reply.run.status).toBe("succeeded");
    joins(await f.waitForSpans());
  });

  it("joins agent roots and all workflow spans to the caller on the wire", async () => {
    const f = await serve();
    const reply = await f.send({ traceparent: HEADER, tracestate: STATE }, { entry: "agents" });
    expect(reply.status).toBe(200); expect(reply.run.status).toBe("succeeded");
    const spans = await f.waitForSpans();
    expect(spans.some((s) => s.name === "chat trace_fixture")).toBe(true);
    joins(spans);
  });

  it.each([
    ["absent", undefined], ["short", "00-123-456-01"], ["version ff", `ff-${TRACE}-${PARENT}-01`],
    ["zero trace", `00-${"0".repeat(32)}-${PARENT}-01`], ["zero parent", `00-${TRACE}-${"0".repeat(16)}-01`],
    ["non-hex", `00-${"g".repeat(32)}-${PARENT}-01`], ["duplicate", [HEADER, HEADER]],
    ["uppercase trace id", `00-${TRACE.toUpperCase()}-${PARENT}-01`], ["uppercase parent id", `00-${TRACE}-${PARENT.toUpperCase()}-01`]
  ] satisfies Array<[string, string | string[] | undefined]>)("CONTROL: ignores %s traceparent and discards tracestate", async (_name, traceparent) => {
    const f = await serve();
    const reply = await f.send({ ...(traceparent === undefined ? {} : { traceparent }), tracestate: STATE });
    expect(reply.status).toBe(200); expect(reply.run.status).toBe("succeeded");
    const spans = await f.waitForSpans();
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
    for (const span of spans) {
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span.traceId).not.toBe("0".repeat(32)); expect(span.traceId).not.toBe(TRACE);
      expect(span.parentSpanId).not.toBe(PARENT); expect(span).not.toHaveProperty("traceState");
    }
  });

  it("keeps a valid parent while dropping malformed tracestate", async () => {
    const f = await serve();
    const reply = await f.send({ traceparent: HEADER, tracestate: "Rojo=1" });
    expect(reply.status).toBe(200); expect(reply.run.status).toBe("succeeded");
    joins(await f.waitForSpans(), TRACE, PARENT, null);
  });

  it("normalises duplicate tracestate keys to the leftmost entry", async () => {
    const f = await serve();
    const reply = await f.send({ traceparent: HEADER, tracestate: "rojo=1,rojo=2" });
    expect(reply.status).toBe(200); expect(reply.run.status).toBe("succeeded");
    joins(await f.waitForSpans(), TRACE, PARENT, "rojo=1");
  });

  it.each(["a2a", "mcp"] as const)("joins a %s mount run to the caller on the wire", async (mount) => {
    const f = await serve();
    const reply = await f.viaMount(mount, { traceparent: HEADER, tracestate: STATE });
    expect(reply.status).toBe(200); expect(reply.body).not.toHaveProperty("error");
    joins(await f.waitForSpans());
  });

  it.each(["a2a", "mcp"] as const)("CONTROL: a %s mount run with an invalid traceparent starts its own trace", async (mount) => {
    const f = await serve();
    const reply = await f.viaMount(mount, { traceparent: `00-${TRACE.toUpperCase()}-${PARENT}-01`, tracestate: STATE });
    expect(reply.status).toBe(200); expect(reply.body).not.toHaveProperty("error");
    for (const span of await f.waitForSpans()) {
      expect(span.traceId).not.toBe(TRACE); expect(span.traceId).not.toBe(TRACE.toUpperCase());
      expect(span.parentSpanId).not.toBe(PARENT); expect(span).not.toHaveProperty("traceState");
    }
  });

  // 32 valid members of 100 characters: about 3.3 KB, far over what is propagated.
  const LONG_STATE = Array.from({ length: 32 }, (_, index) => `k${index}=${"v".repeat(100)}`).join(",");
  it.each(["studio", "a2a", "mcp"] as const)("caps a long caller tracestate at 512 characters on a %s run, leftmost members kept", async (via) => {
    const f = await serve();
    const headers = { traceparent: HEADER, tracestate: LONG_STATE };
    const reply = via === "studio" ? await f.send(headers) : await f.viaMount(via, headers);
    expect(reply.status).toBe(200);
    const spans = await f.waitForSpans();
    const states = new Set(spans.filter((s) => s.traceState !== undefined).map((s) => s.traceState));
    expect(states.size).toBe(1);
    const [state] = [...states] as string[];
    expect(state.length).toBeLessThanOrEqual(512);
    expect(LONG_STATE.startsWith(`${state},`)).toBe(true);
  });

  it("keeps concurrent callers on their own trace and parent ids", async () => {
    const f = await serve();
    const [a, b] = await Promise.all([
      f.send({ traceparent: HEADER, tracestate: STATE }),
      f.send({ traceparent: `00-${TRACE_B}-${PARENT_B}-01`, tracestate: "vendor=second" })
    ]);
    expect(a.run.status).toBe("succeeded"); expect(b.run.status).toBe("succeeded");
    const spans = await f.waitForSpans(2);
    const byRun = (id: string) => spans.filter((s) => s.attributes.some((kv) => kv.key === "omega.run.id" && kv.value.stringValue === id));
    joins(byRun(a.run.id)); joins(byRun(b.run.id), TRACE_B, PARENT_B, "vendor=second");
  });

  it("retains a delayed background run's context while another request starts", async () => {
    const f = await serve();
    const queued = await f.send({ traceparent: HEADER, tracestate: STATE, prefer: "respond-async" }, { afterSeconds: 1 });
    expect(queued.status).toBe(202); expect(queued.run.status).toBe("queued");
    const other = await f.send({ traceparent: `00-${TRACE_B}-${PARENT_B}-01`, tracestate: "vendor=second" });
    expect(other.run.status).toBe("succeeded");
    expect((await f.client.join(queued.run.id)).status).toBe("succeeded");
    const spans = await f.waitForSpans(2);
    expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([TRACE, TRACE_B]));
    joins(spans.filter((s) => s.traceId === TRACE));
    joins(spans.filter((s) => s.traceId === TRACE_B), TRACE_B, PARENT_B, "vendor=second");
  });
});
