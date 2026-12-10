// The context-overflow guard on a real AnthropicMessagesProvider with a scripted fetch that simulates the prompt cache:
// a request's cached prefix is the longest earlier request's marked prefix it repeats message for message, and the reply's
// usage reports cache_read_input_tokens and cache_creation_input_tokens from that (chars / 4 per token). 100,000-token
// input window, about 3,000 tokens of tool result per turn, 60 turns. Zero spend; the runtime and the tool are real.
import { beforeAll, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type ModelProvider } from "./models.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec } from "./types.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const TURNS = 60;
const WINDOW = 100_000;

const agent: AgentSpec = { id: "refill-agent", name: "Refill", model: "anthropic:claude-sonnet-4-5", instructions: "Read the files.", tools: ["read"], sandbox: { mode: "none" } };

function stripMarks(value: Json): Json {
  if (Array.isArray(value)) return value.map(stripMarks);
  if (value === null || typeof value !== "object") return value;
  const out: { [key: string]: Json } = {};
  for (const [key, item] of Object.entries(value)) if (key !== "cache_control") out[key] = stripMarks(item);
  return out;
}
const hasMark = (message: Json): boolean => JSON.stringify(message).includes("cache_control");

function simulate(refillFraction: number | undefined) {
  const marked: string[][] = []; // earlier requests' marked prefixes, one JSON string per message
  const rows: { total: number; read: number; created: number; messages: number }[] = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: Json[]; tools?: Json; system?: Json };
    const messages = body.messages;
    const per = messages.map((message) => JSON.stringify(stripMarks(message)));
    const tokensOf = (list: string[]) => list.reduce((total, text) => total + Math.ceil(text.length / 4), 0);
    const base = Math.ceil((JSON.stringify(body.tools ?? null).length + JSON.stringify(body.system ?? null).length) / 4);
    let markIndex = -1;
    messages.forEach((message, index) => { if (hasMark(message)) markIndex = index; });
    let read = 0;
    for (const prefix of marked) {
      if (prefix.length <= per.length && prefix.every((text, index) => text === per[index])) read = Math.max(read, tokensOf(prefix));
    }
    const upTo = per.slice(0, markIndex + 1);
    if (markIndex >= 0) marked.push(upTo);
    const total = base + tokensOf(per);
    const created = base + tokensOf(upTo) - Math.min(read + base, base + tokensOf(upTo));
    rows.push({ total, read: read + base, created, messages: messages.length });
    calls += 1;
    const content: Json[] = calls <= TURNS
      ? [{ type: "tool_use", id: `toolu_${calls}`, name: "read", input: { path: `doc-${calls}.txt` } }]
      : [{ type: "text", text: "All read." }];
    const reply = {
      id: `msg_${calls}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content,
      stop_reason: calls <= TURNS ? "tool_use" : "end_turn",
      usage: { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: created, cache_read_input_tokens: read + base }
    };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const inner = new AnthropicMessagesProvider({
    id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x", fetch: fetchImpl
  });
  const provider = new Proxy(inner, {
    get(target, property) {
      if (property === "stream") return undefined;
      if (property === "limits") return { inputTokens: { value: WINDOW } };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, property) {
      return property !== "stream" && Reflect.has(target, property);
    }
  }) as ModelProvider;
  const trace = new InMemoryTraceSink();
  const tools = new ToolRegistry().register({
    name: "read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    async execute(args) { return `${String((args as { path: string }).path)}:${"x".repeat(12_000)}`; }
  });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, streaming: "off", maxTurns: 100 });
  const run = async () => {
    const out = await runtime.run(agent, { input: "Read every file.", sessionId: "refill-session" }, refillFraction === undefined ? {} : { contextOverflowRefillFraction: refillFraction });
    const fires = trace.events.filter((event) => event.kind === "model.context_overflow.trimmed").length;
    return { out, fires, rows, requests: calls };
  };
  return run;
}

describe("contextOverflowRefillFraction on an Anthropic-shaped cache", () => {
  let absent: Awaited<ReturnType<ReturnType<typeof simulate>>>;
  let half: typeof absent;
  let explicit: typeof absent;
  beforeAll(async () => {
    absent = await simulate(undefined)();
    half = await simulate(0.5)();
    explicit = await simulate(0.75)();
  }, 120_000);
  const sum = (rows: { created: number }[]) => rows.reduce((total, row) => total + row.created, 0);

  it("a lower fraction cuts about half as often and writes less cache per turn, every request within the window", () => {
    console.info(`refill 0.75: ${absent.fires} cuts, cache_creation ${sum(absent.rows)} tokens over ${absent.requests} calls (${Math.round(sum(absent.rows) / absent.requests)} per call); refill 0.5: ${half.fires} cuts, ${sum(half.rows)} tokens (${Math.round(sum(half.rows) / half.requests)} per call)`);
    expect(absent.fires).toBeGreaterThanOrEqual(3);
    expect(half.fires).toBeGreaterThanOrEqual(1);
    expect(half.fires * 1.5).toBeLessThanOrEqual(absent.fires + 1);
    expect(sum(half.rows) / half.requests).toBeLessThan(sum(absent.rows) / absent.requests);
    for (const row of [...absent.rows, ...half.rows]) expect(row.total).toBeLessThanOrEqual(WINDOW);
  });

  it("an absent option is the default 0.75: the same requests as an explicit 0.75", () => {
    expect(explicit.rows).toEqual(absent.rows);
    expect(explicit.fires).toBe(absent.fires);
  });

  it("the same final answer and tool calls on and off when the cut removes nothing the answer needs", () => {
    expect(absent.out.content).toBe("All read.");
    expect(half.out.content).toBe(absent.out.content);
    expect(half.out.toolResults.map((result) => result.name)).toEqual(absent.out.toolResults.map((result) => result.name));
  });

  it("refuses a fraction outside (0, 0.95]", async () => {
    for (const bad of [0, -0.1, 0.96, 1, Number.NaN]) {
      await expect(simulate(bad)()).rejects.toThrow(/contextOverflowRefillFraction/);
    }
  });
});
