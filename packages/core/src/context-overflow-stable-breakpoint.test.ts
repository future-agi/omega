// cacheSafeOverflowTrim on a real AnthropicMessagesProvider with a scripted fetch that simulates Anthropic's prompt cache:
// every cache_control mark makes the prefix up to it a cache entry; a request reads the longest earlier entry that equals
// its own prefix at a mark or at most 20 blocks (messages) before one, and writes the rest up to its last mark (chars / 4
// per token). 100,000-token input window, about 3,000 tokens of tool result per turn, 60 turns. Zero spend.
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ProviderRegistry, type ModelProvider } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec } from "./types.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const TURNS = 60;
const WINDOW = 100_000;
const LOOKBACK = 20;

const agent: AgentSpec = { id: "stable-agent", name: "Stable", model: "anthropic:claude-sonnet-4-5", instructions: "Read the files.", tools: ["read"], sandbox: { mode: "none" } };

function stripMarks(value: Json): Json {
  if (Array.isArray(value)) return value.map(stripMarks);
  if (value === null || typeof value !== "object") return value;
  const out: { [key: string]: Json } = {};
  for (const [key, item] of Object.entries(value)) if (key !== "cache_control") out[key] = stripMarks(item);
  return out;
}
const countMarks = (value: Json): number => JSON.stringify(value).split("cache_control").length - 1;

interface Row { total: number; read: number; created: number; marks: number; stableMarks: number }

function simulate(option: boolean | undefined) {
  const entries = new Set<string>();
  const rows: Row[] = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: Json[]; tools?: Json; system?: Json };
    const messages = body.messages;
    const per = messages.map((message) => JSON.stringify(stripMarks(message)));
    const tokens = per.map((text) => Math.ceil(text.length / 4));
    const base = Math.ceil((JSON.stringify(body.tools ?? null).length + JSON.stringify(body.system ?? null).length) / 4);
    const hashes: string[] = [];
    let running = createHash("sha1").update(JSON.stringify([body.tools ?? null, body.system ?? null])).digest("hex");
    for (const text of per) { running = createHash("sha1").update(running + text).digest("hex"); hashes.push(running); }
    const prefixTokens = (length: number) => base + tokens.slice(0, length).reduce((a, b) => a + b, 0);
    const marked = messages.map((message, index) => (JSON.stringify(message).includes("cache_control") ? index : -1)).filter((index) => index >= 0);
    let read = base; // the system and tools entry is always there after the first request
    for (const mark of marked) {
      for (let length = mark + 1; length >= Math.max(1, mark + 1 - LOOKBACK); length -= 1) {
        if (entries.has(hashes[length - 1]!)) { read = Math.max(read, prefixTokens(length)); break; }
      }
    }
    const last = marked.length > 0 ? marked[marked.length - 1]! : -1;
    const written = last >= 0 ? prefixTokens(last + 1) : base;
    for (const mark of marked) entries.add(hashes[mark]!);
    rows.push({ total: prefixTokens(per.length), read, created: Math.max(0, written - read), marks: countMarks(body as unknown as Json), stableMarks: Math.max(0, marked.length - 1) });
    calls += 1;
    const content: Json[] = calls <= TURNS
      ? [{ type: "tool_use", id: `toolu_${calls}`, name: "read", input: { path: `doc-${calls}.txt` } }]
      : [{ type: "text", text: "All read." }];
    const reply = {
      id: `msg_${calls}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content,
      stop_reason: calls <= TURNS ? "tool_use" : "end_turn",
      usage: { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: Math.max(0, written - read), cache_read_input_tokens: read }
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
  return async () => {
    const out = await runtime.run(agent, { input: "Read every file.", sessionId: "stable-session" }, option === undefined ? {} : { cacheSafeOverflowTrim: option });
    const cuts = trace.events.filter((event) => event.kind === "model.context_overflow.trimmed").map((event) => event.data as { estimatedTokens: number; estimatedTokensAfter: number });
    return { out, cuts, rows };
  };
}

describe("cacheSafeOverflowTrim on an Anthropic-shaped cache", () => {
  let absent: Awaited<ReturnType<ReturnType<typeof simulate>>>;
  let off: typeof absent;
  let on: typeof absent;
  beforeAll(async () => {
    absent = await simulate(undefined)();
    off = await simulate(false)();
    on = await simulate(true)();
  }, 180_000);
  const sum = (rows: Row[]) => rows.reduce((total, row) => total + row.created, 0);

  it("a cut with the option on writes only the edited tail, not the whole request", () => {
    const big = absent.rows.filter((row) => row.created > 40_000).map((row) => row.created);
    const marked = on.rows.filter((row) => row.stableMarks > 0);
    console.info(`off: ${absent.cuts.length} cuts, ${big.length} writes over 40k tokens (${big.join(", ")}), cache_creation ${sum(absent.rows)} tokens over ${absent.rows.length} calls; on: ${on.cuts.length} cuts, stable marks on ${marked.length} requests, their writes ${marked.map((row) => row.created).join(", ")}, cache_creation ${sum(on.rows)} tokens`);
    expect(absent.cuts.length).toBeGreaterThanOrEqual(3);
    expect(big.length).toBeGreaterThanOrEqual(3);
    expect(marked.length).toBe(on.cuts.length);
    // The first cuts rewrite only the receipts and the newest turn. A later cut that has used up the recent results and
    // must reach back into older ones rewrites about the whole request, as the default does (documented).
    expect(marked.filter((row) => row.created < 10_000).length).toBeGreaterThanOrEqual(3);
    expect(sum(on.rows)).toBeLessThan(sum(absent.rows) * 0.6);
  });

  it("every request stays within the window and carries at most four cache marks", () => {
    for (const row of [...absent.rows, ...on.rows]) {
      expect(row.total).toBeLessThanOrEqual(WINDOW);
      expect(row.marks).toBeLessThanOrEqual(4);
    }
  });

  it("with the option off or absent, the requests are the same as before: no stable mark anywhere", () => {
    expect(off.rows).toEqual(absent.rows);
    expect(absent.rows.every((row) => row.stableMarks === 0)).toBe(true);
  });

  it("the same final answer and tool calls on and off", () => {
    expect(absent.out.content).toBe("All read.");
    expect(on.out.content).toBe(absent.out.content);
    expect(on.out.toolResults.map((result) => result.name)).toEqual(absent.out.toolResults.map((result) => result.name));
  });
});
