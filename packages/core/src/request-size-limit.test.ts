// A model request that outgrows the route's request-body limit (HTTP 413) or the model's context window (a
// `context_length_exceeded` refusal) is kept under the limit before it is sent, and a refusal of that kind is answered
// with one cut and one more send. Each route here is a local stub on 127.0.0.1 that measures the raw request body.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { chatCompletionsModel } from "./framework.js";
import { createProviderFromModel, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, ModelLimits, ModelProvider } from "./types.js";

interface Seen { readonly bytes: number; readonly status: number; readonly body: string; readonly tools: number }
type Refusal = { readonly kind: "body"; readonly aboveBytes: number } | { readonly kind: "context"; readonly aboveTokens: number };
interface Stub { readonly baseUrl: string; readonly seen: Seen[]; close(): Promise<void> }

const MODEL = "openai/gpt-5.5";
const GOAL = "Read part-0 onward with big_read, one part a turn, then say done.";

/** The stub answers `turns` tool calls, one a turn, then the final answer; a refused request does not count as a turn. */
async function startStub(refusal: Refusal, turns: number): Promise<Stub> {
  const seen: Seen[] = [];
  let answered = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.method === "GET") return reply(200, { object: "list", data: [{ id: MODEL, object: "model" }] });
      const raw = Buffer.concat(chunks);
      const text = raw.toString("utf8");
      const body = JSON.parse(text) as { stream?: boolean; messages?: Array<{ role: string }> };
      const record = (status: number) => seen.push({ bytes: raw.byteLength, status, body: text, tools: (body.messages ?? []).filter((m) => m.role === "tool").length });
      if (refusal.kind === "body" && raw.byteLength > refusal.aboveBytes) {
        record(413);
        res.writeHead(413, { "content-type": "text/html" });
        return res.end("<html><head><title>413 Request Entity Too Large</title></head><body>413 Request Entity Too Large</body></html>");
      }
      const tokens = Math.ceil(raw.byteLength / 4);
      if (refusal.kind === "context" && tokens > refusal.aboveTokens) {
        record(400);
        return reply(400, { error: { message: "This request is too long for the model.", type: "invalid_request_error", param: "messages", code: "context_length_exceeded" } });
      }
      record(200);
      const call = answered;
      answered += 1;
      const message = call < turns
        ? { role: "assistant", content: null, tool_calls: [{ id: `call_${call}`, type: "function", function: { name: "big_read", arguments: JSON.stringify({ part: call }) } }] }
        : { role: "assistant", content: "done" };
      const finish = call < turns ? "tool_calls" : "stop";
      const usage = { prompt_tokens: tokens, completion_tokens: 8, total_tokens: tokens + 8 };
      if (body.stream !== true) return reply(200, { id: `c${seen.length}`, object: "chat.completion", model: MODEL, choices: [{ index: 0, message, finish_reason: finish }], usage });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (choices: unknown[], extra: object = {}) => res.write(`data: ${JSON.stringify({ id: `c${seen.length}`, object: "chat.completion.chunk", model: MODEL, choices, ...extra })}\n\n`);
      chunk([{ index: 0, delta: { role: "assistant", content: message.content ?? "" } }]);
      if ("tool_calls" in message && message.tool_calls !== undefined) chunk([{ index: 0, delta: { tool_calls: message.tool_calls.map((c, index) => ({ index, ...c })) } }]);
      chunk([{ index: 0, delta: {}, finish_reason: finish }]);
      chunk([], { usage });
      res.end("data: [DONE]\n\n");
    });
  });
  // A turn on a loaded host can take longer than the default 5 s keep-alive: a socket the stub closed meanwhile would
  // fail the next request before it is answered.
  server.keepAliveTimeout = 120_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

const cleanups: Array<() => Promise<void> | void> = [];
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-request-size-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
});
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function stub(refusal: Refusal, turns: number): Promise<Stub> {
  const started = await startStub(refusal, turns);
  cleanups.push(() => started.close());
  return started;
}

function bigRead(chars: number) {
  return defineTool({
    name: "big_read",
    description: "Read one large part.",
    inputSchema: { type: "object", properties: { part: { type: "number" } }, required: ["part"], additionalProperties: false },
    execute: async (input: { part: number }) => `part-${input.part}: ${"row of measured output text ".repeat(Math.ceil(chars / 28)).slice(0, chars)}`
  });
}

function agent(model: string): AgentSpec {
  return { id: "bodycap-agent", name: "Body cap agent", instructions: "Do the task with your tools.", model, tools: ["big_read"], sandbox: { mode: "local", root } };
}

function runtimeFor(provider: ModelProvider, trace: InMemoryTraceSink, chars: number, streaming: "off" | "auto" = "auto"): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(bigRead(chars)),
    maxTurns: 40,
    streaming,
    trace
  });
}

function relay(fake: Stub, limits?: ModelLimits): ModelProvider {
  return chatCompletionsModel({ id: "relay", baseUrl: fake.baseUrl, model: MODEL, ...(limits !== undefined ? { limits } : {}) });
}

function limitEvents(trace: InMemoryTraceSink): JsonObject[] {
  return trace.events.filter((event) => (event.kind as string) === "model.context_compacted_for_limit").map((event) => event.data);
}

describe("request size limits: a request over the route's body or context limit is cut, and a 413 or context-length refusal is answered with one cut and one more send", () => {
  for (const streaming of ["auto", "off"] as const) {
    it(`a long session with large tool outputs finishes under a route that answers 413 above 120000 bytes (streaming ${streaming})`, async () => {
      const fake = await stub({ kind: "body", aboveBytes: 120_000 }, 14);
      const trace = new InMemoryTraceSink();
      const output = await runtimeFor(relay(fake), trace, 24_000, streaming).run(agent("relay"), { input: GOAL, sessionId: `bodycap-long-${streaming}` });

      expect(output.content).toBe("done");
      expect(fake.seen.filter((entry) => entry.status === 200)).toHaveLength(15);
      expect(fake.seen.filter((entry) => entry.status === 413)).toHaveLength(1);
      const events = limitEvents(trace);
      expect(events.length).toBeGreaterThan(0);
      expect(events[0]).toMatchObject({ cause: "body_too_large", trigger: "provider_rejection", status: 413 });
      expect(events.every((event) => event.cause === "body_too_large")).toBe(true);
    });
  }

  it("a 413 gets one cut and one more send: the event names the cause, the sizes before and after, and the limit", async () => {
    const fake = await stub({ kind: "body", aboveBytes: 90_000 }, 5);
    const trace = new InMemoryTraceSink();
    const output = await runtimeFor(relay(fake), trace, 24_000).run(agent("relay"), { input: GOAL, sessionId: "bodycap-413" });

    expect(output.content).toBe("done");
    const refused = fake.seen.findIndex((entry) => entry.status === 413);
    expect(refused).toBeGreaterThan(0);
    expect(fake.seen[refused + 1]).toMatchObject({ status: 200 });
    expect(fake.seen[refused + 1]!.bytes).toBeLessThan(fake.seen[refused]!.bytes);
    expect(fake.seen[refused + 1]!.bytes).toBeLessThanOrEqual(90_000);
    // The resend is a new, smaller request: the newest tool result reaches the model whole.
    expect(fake.seen[refused + 1]!.body).toContain(`part-${fake.seen[refused]!.tools - 1}: row of measured output text`);
    const [event] = limitEvents(trace);
    expect(event).toMatchObject({ cause: "body_too_large", trigger: "provider_rejection", status: 413, turn: refused });
    expect(event!.bytes).toEqual(expect.any(Number));
    expect(event!.bytesAfter as number).toBeLessThan(event!.bytes as number);
    expect(event!.limitBytes as number).toBeLessThan(fake.seen[refused]!.bytes);
    expect(event!.bytesAfter as number).toBeLessThanOrEqual(event!.limitBytes as number);
  });

  it("a context_length_exceeded refusal that states no window gets one cut and one more send, and the event names the cause and the tokens", async () => {
    const fake = await stub({ kind: "context", aboveTokens: 25_000 }, 8);
    const trace = new InMemoryTraceSink();
    const output = await runtimeFor(relay(fake), trace, 24_000).run(agent("relay"), { input: GOAL, sessionId: "bodycap-context" });

    expect(output.content).toBe("done");
    const refused = fake.seen.filter((entry) => entry.status === 400);
    expect(refused).toHaveLength(1);
    const at = fake.seen.findIndex((entry) => entry.status === 400);
    expect(fake.seen[at + 1]).toMatchObject({ status: 200 });
    const [event] = limitEvents(trace);
    expect(event).toMatchObject({ cause: "context_length", trigger: "provider_rejection", status: 400 });
    expect(event!.tokensAfter as number).toBeLessThan(event!.tokens as number);
    expect(event!.limitTokens).toEqual(expect.any(Number));
  });

  it("a request the cut cannot bring under the limit fails with a typed error naming the bytes and the limit, and no third call", async () => {
    // 2,000 bytes: the first request fits, and once a tool result is in, the system prompt, the goal, the tool schema
    // and the newest turn alone pass it, so no cut can fit.
    const fake = await stub({ kind: "body", aboveBytes: 2_000 }, 3);
    const trace = new InMemoryTraceSink();
    const failure = await runtimeFor(relay(fake), trace, 24_000).run(agent("relay"), { input: GOAL, sessionId: "bodycap-too-large" }).then(
      () => undefined,
      (error: unknown) => error as Error & Record<string, unknown>
    );

    expect(failure).toBeDefined();
    expect(failure!.name).toBe("ModelRequestTooLargeError");
    expect(failure!.code).toBe("OMEGA_MODEL_REQUEST_TOO_LARGE");
    expect(failure!.reason).toBe("body_too_large");
    expect(failure!.bytes).toEqual(expect.any(Number));
    expect(failure!.limitBytes).toEqual(expect.any(Number));
    expect(failure!.message).toContain(`${String(failure!.bytes)} bytes`);
    expect(failure!.message).toContain(`${String(failure!.limitBytes)}-byte limit`);
    // The turn's request is refused, cut and refused once more at most: no third call.
    const refused = fake.seen.findIndex((entry) => entry.status === 413);
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(fake.seen.slice(refused).length).toBeLessThanOrEqual(2);
    expect(fake.seen.slice(refused).every((entry) => entry.status === 413)).toBe(true);
    expect(String(failure!.message)).not.toContain("<html>");
  });

  it("a route that declares a request-body limit is cut before sending, and no request gets a 413", async () => {
    const fake = await stub({ kind: "body", aboveBytes: 120_000 }, 10);
    const trace = new InMemoryTraceSink();
    const limits = { requestBodyBytes: { value: 120_000, source: "configured" } } as unknown as ModelLimits;
    const output = await runtimeFor(relay(fake, limits), trace, 24_000).run(agent("relay"), { input: GOAL, sessionId: "bodycap-declared" });

    expect(output.content).toBe("done");
    expect(fake.seen.every((entry) => entry.status === 200 && entry.bytes <= 120_000)).toBe(true);
    const events = limitEvents(trace);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]).toMatchObject({ cause: "body_too_large", trigger: "estimate", limitBytes: 120_000 });
  });

  it("a request under the declared limit is sent byte for byte as on a route that declares none", async () => {
    const run = async (limits?: ModelLimits) => {
      const fake = await stub({ kind: "body", aboveBytes: 10_000_000 }, 3);
      const trace = new InMemoryTraceSink();
      await runtimeFor(relay(fake, limits), trace, 2_000).run(agent("relay"), { input: GOAL, sessionId: "bodycap-identical" });
      return { bodies: fake.seen.map((entry) => entry.body), events: limitEvents(trace) };
    };
    const plain = await run();
    const declared = await run({ requestBodyBytes: { value: 1_000_000, source: "configured" } } as unknown as ModelLimits);
    expect(declared.bodies).toHaveLength(4);
    expect(declared.bodies).toEqual(plain.bodies);
    expect(declared.events).toEqual([]);
  });

  it("the one-key gateway route keeps a request under its 2 MiB relay body limit by cutting before sending", async () => {
    const fake = await stub({ kind: "body", aboveBytes: 2 * 1024 * 1024 }, 12);
    const trace = new InMemoryTraceSink();
    const provider = createProviderFromModel(`futureagi:${MODEL}`, { env: { AGENTCC_API_KEY: "sk-agentcc-bodycaptestkey001", AGENTCC_BASE_URL: fake.baseUrl }, retry: false });
    const output = await runtimeFor(provider, trace, 240_000).run(agent(`futureagi:${MODEL}`), { input: GOAL, sessionId: "bodycap-onekey" });

    expect(output.content).toBe("done");
    expect(fake.seen.filter((entry) => entry.status === 413)).toEqual([]);
    expect(Math.max(...fake.seen.map((entry) => entry.bytes))).toBeLessThanOrEqual(2 * 1024 * 1024);
    const events = limitEvents(trace);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]).toMatchObject({ cause: "body_too_large", trigger: "estimate", limitBytes: 1_887_436 });
  }, 60_000);

  it("the one-key replay gate holds: a 413 on the one-key gateway route is not sent again", async () => {
    const fake = await stub({ kind: "body", aboveBytes: 100_000 }, 6);
    const trace = new InMemoryTraceSink();
    const provider = createProviderFromModel(`futureagi:${MODEL}`, { env: { AGENTCC_API_KEY: "sk-agentcc-bodycaptestkey001", AGENTCC_BASE_URL: fake.baseUrl }, retry: false });
    await expect(runtimeFor(provider, trace, 24_000).run(agent(`futureagi:${MODEL}`), { input: GOAL, sessionId: "bodycap-onekey-gate" })).rejects.toThrow();

    expect(fake.seen.filter((entry) => entry.status === 413)).toHaveLength(1);
    expect(fake.seen.at(-1)!.status).toBe(413);
    expect(limitEvents(trace)).toEqual([]);
  });
});
