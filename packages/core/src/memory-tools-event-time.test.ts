import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, readBitemporalEnvelope } from "@omega/memory";
import { agent, runAgent } from "./framework.js";
import { memoryTools, type MemoryToolsOptions } from "./memory-tools.js";
import type { JsonObject, MemoryRecord, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "./types.js";

const NOW = "2026-11-20T12:00:00.000Z";
const WARNING_CODE = "OMEGA_MEMORY_AUTO_EVENT_TIME_UNRECOGNISED";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function bare(): InMemoryMemoryStore {
  return new InMemoryMemoryStore({ embedder: null, lexical: null, selector: null, graph: false });
}

/** A scripted model: calls `toolName` with `args` on its first turn, then echoes the tool result. */
function scripted(toolName: string, args: Record<string, unknown>): ModelProvider & { readonly results: string[] } {
  const results: string[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const last = [...request.messages].reverse().find((message) => message.role === "tool");
      if (last === undefined) return { content: "", toolCalls: [{ id: `call_${toolName}`, name: toolName, arguments: args as never }] };
      const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
      results.push(text);
      return { content: `done: ${text}` };
    }
  } as ModelProvider & { readonly results: string[] };
}

async function runTool(
  store: InMemoryMemoryStore,
  tools: ToolDefinition[],
  toolName: string,
  args: Record<string, unknown>,
  sessionId = "s1"
): Promise<string> {
  const provider = scripted(toolName, args);
  await runAgent(agent({ name: "C", instructions: "x", model: "scripted", tools }), "Go.", {
    providers: [provider],
    memory: store,
    run: { userId: "ada", sessionId }
  });
  return provider.results[0]!;
}

async function saved(store: InMemoryMemoryStore, content: string): Promise<MemoryRecord> {
  const records = await store.list();
  const exact = records.find((record) => record.content === content);
  if (exact !== undefined) return exact;
  // A masked write changes the content; accept a prefix match only when it names exactly one record.
  const byPrefix = records.filter((record) => record.content.startsWith(content.slice(0, 12)));
  if (byPrefix.length !== 1) throw new Error(`expected one stored record for ${content}, found ${byPrefix.length}`);
  return byPrefix[0]!;
}

function opts(store: InMemoryMemoryStore, extra: Record<string, unknown>): MemoryToolsOptions {
  return { store, ...extra } as unknown as MemoryToolsOptions;
}

function captureWarnings(): { readonly calls: unknown[][] } {
  const spy = vi.spyOn(globalThis.process, "emitWarning").mockImplementation((() => undefined) as never);
  return { calls: spy.mock.calls as unknown[][] };
}

const DATED = "Yesterday I moved to Cedar Hall.";
const EXPECTED_DAY = "2026-11-19T00:00:00.000Z";

describe("memoryTools event-time envelope", () => {
  it("ET1 a dated fact saved through memory_remember stores its event-time envelope", async () => {
    const store = bare();
    const result = await runTool(store, memoryTools({ store }), "memory_remember", { fact: DATED });
    expect(result).toContain('"ok":true');
    const record = await saved(store, DATED);
    expect(record.content).toBe(DATED);
    const metadata = JSON.parse(JSON.stringify(record.metadata ?? {})) as JsonObject;
    expect(readBitemporalEnvelope(metadata as never)).toEqual({
      protocol: "omega-memory-temporal/v1",
      validFrom: EXPECTED_DAY,
      recordedAt: NOW,
      coverage: "asserted"
    });
    expect((metadata.source as { timestamp?: string } | undefined)?.timestamp).toBeTypeOf("string");
  });

  it("ET2 a dated fact with replaces keeps supersedes and the envelope", async () => {
    const store = bare();
    const old = await store.put({ scope: "user", ownerId: "ada", content: "I live in Oak Hall.", tags: [], importance: 0.8 });
    vi.setSystemTime(new Date("2026-11-20T12:00:01.000Z"));
    const result = await runTool(store, memoryTools({ store }), "memory_remember", { fact: DATED, replaces: [old.id] });
    expect(result).toContain('"ok":true');
    const record = await saved(store, DATED);
    expect(JSON.stringify(record.metadata)).toContain(old.id);
    expect(readBitemporalEnvelope(record.metadata as never)?.validFrom).toBe(EXPECTED_DAY);
  });

  it("ET3 with the store's sourceTimeEnvelope on, a dated fact keeps the event-time envelope", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: null, selector: null, graph: false, sourceTimeEnvelope: true });
    await runTool(store, memoryTools({ store }), "memory_remember", { fact: DATED });
    const record = await saved(store, DATED);
    expect(readBitemporalEnvelope(record.metadata as never)).toMatchObject({ validFrom: EXPECTED_DAY, coverage: "asserted" });
  });

  it("ET4 an inherited autoEventTime false leaves it on", async () => {
    const store = bare();
    const options = Object.create({ autoEventTime: false }) as Record<string, unknown>;
    options.store = store;
    const warnings = captureWarnings();
    await runTool(store, memoryTools(options as unknown as MemoryToolsOptions), "memory_remember", { fact: DATED });
    const record = await saved(store, DATED);
    expect(readBitemporalEnvelope(record.metadata as never)?.validFrom).toBe(EXPECTED_DAY);
    expect(warnings.calls).toHaveLength(0);
  });

  it("ET5 an accessor autoEventTime is never invoked: off, one value-free warning per tool set", async () => {
    const store = bare();
    const getter = vi.fn(() => "SECRET-VALUE");
    const options: Record<string, unknown> = { store };
    Object.defineProperty(options, "autoEventTime", { get: getter, enumerable: true });
    const warnings = captureWarnings();
    const tools = memoryTools(options as unknown as MemoryToolsOptions);
    await runTool(store, tools, "memory_remember", { fact: DATED });
    await runTool(store, tools, "memory_remember", { fact: "Yesterday I moved to Elm Court." }, "s2");
    expect(getter).not.toHaveBeenCalled();
    expect((await saved(store, DATED)).metadata?.omegaTemporal).toBeUndefined();
    expect((await saved(store, "Yesterday I moved to Elm Court.")).metadata?.omegaTemporal).toBeUndefined();
    expect(warnings.calls).toHaveLength(1);
    expect(warnings.calls[0]![1]).toBe(WARNING_CODE);
    expect(String(warnings.calls[0]![0])).not.toContain("SECRET-VALUE");
  });

  it("ET6 an unrecognised autoEventTime value is off with one value-free warning", async () => {
    for (const value of ["maybe", 1]) {
      const store = bare();
      const warnings = captureWarnings();
      const tools = memoryTools(opts(store, { autoEventTime: value }));
      await runTool(store, tools, "memory_remember", { fact: DATED });
      await runTool(store, tools, "memory_remember", { fact: "Yesterday I moved to Elm Court." }, "s2");
      expect((await saved(store, DATED)).metadata?.omegaTemporal).toBeUndefined();
      expect(warnings.calls).toHaveLength(1);
      expect(warnings.calls[0]![1]).toBe(WARNING_CODE);
      expect(String(warnings.calls[0]![0])).not.toContain(String(value));
      vi.restoreAllMocks();
    }
  });

  it("ET7 a masked write keeps its masking and its envelope", async () => {
    const store = bare();
    const fact = "Yesterday I changed my email to ada@example.com.";
    const result = await runTool(store, memoryTools({ store }), "memory_remember", { fact });
    const parsed = JSON.parse(result.replace(/^done: /, "")) as JsonObject;
    expect(parsed.ok).toBe(true);
    expect(parsed.masked).toBeDefined();
    const record = (await store.list()).find((r) => r.content.includes("changed my email"))!;
    expect(record.content).not.toContain("ada@example.com");
    const envelope = readBitemporalEnvelope(record.metadata as never);
    expect(envelope).toBeDefined();
    expect(JSON.stringify(envelope)).not.toContain("@");
  });

  it("ET8 context.remember receives the envelope in metadata", async () => {
    const store = bare();
    const received: Record<string, unknown>[] = [];
    const context = {
      userId: "ada",
      sessionId: "s",
      remember: async (draft: Record<string, unknown>) => {
        received.push(draft);
        return { id: "m1", ...draft } as unknown as MemoryRecord;
      }
    };
    const [remember] = memoryTools({ store });
    await (remember!.execute as (a: unknown, c: unknown) => Promise<unknown>)({ fact: DATED }, context);
    expect(received).toHaveLength(1);
    expect(readBitemporalEnvelope(received[0]!.metadata as never)).toMatchObject({ validFrom: EXPECTED_DAY, recordedAt: NOW });
  });
});

describe("memoryTools event-time controls", () => {
  it("C1 an undated fact carries no envelope and the BASE record", async () => {
    const store = bare();
    const received: Record<string, unknown>[] = [];
    const context = {
      userId: "ada",
      sessionId: "s",
      remember: async (draft: Record<string, unknown>) => {
        received.push(draft);
        return { id: "m1", ...draft } as unknown as MemoryRecord;
      }
    };
    const [remember] = memoryTools({ store });
    await (remember!.execute as (a: unknown, c: unknown) => Promise<unknown>)({ fact: "I prefer aisle seats." }, context);
    expect(received).toEqual([
      { scope: "user", ownerId: "ada", kind: "semantic", content: "I prefer aisle seats.", tags: ["memory_tools"], importance: 0.8 }
    ]);
    expect("metadata" in received[0]!).toBe(false);
  });

  it("C2 own false and off words turn it off without a warning", async () => {
    for (const value of [false, "false", "off", "0", "no", " OFF "]) {
      const store = bare();
      const warnings = captureWarnings();
      await runTool(store, memoryTools(opts(store, { autoEventTime: value })), "memory_remember", { fact: DATED });
      expect((await saved(store, DATED)).metadata?.omegaTemporal).toBeUndefined();
      expect(warnings.calls).toHaveLength(0);
      vi.restoreAllMocks();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(NOW));
    }
  });

  it("C3 a future day is refused", async () => {
    const store = bare();
    await runTool(store, memoryTools({ store }), "memory_remember", { fact: "I fly to Lisbon tomorrow." });
    expect((await saved(store, "I fly to Lisbon tomorrow.")).metadata?.omegaTemporal).toBeUndefined();
  });

  it("C4 vague or multi-phrase text abstains", async () => {
    for (const fact of ["I moved last week.", "I moved yesterday and unpacked two days ago."]) {
      const store = bare();
      await runTool(store, memoryTools({ store }), "memory_remember", { fact });
      expect((await saved(store, fact)).metadata?.omegaTemporal).toBeUndefined();
    }
  });

  it("C5 no signed-in user stores nothing", async () => {
    const store = bare();
    const remember = vi.fn();
    const [tool] = memoryTools({ store });
    const result = await (tool!.execute as (a: unknown, c: unknown) => Promise<JsonObject>)({ fact: DATED }, { remember, sessionId: "s" });
    expect(result.ok).toBe(false);
    expect(remember).not.toHaveBeenCalled();
  });

  it("C6 with sourceTimeEnvelope on, an undated fact keeps the source-time envelope", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: null, selector: null, graph: false, sourceTimeEnvelope: true });
    await runTool(store, memoryTools({ store }), "memory_remember", { fact: "I prefer aisle seats." });
    const record = await saved(store, "I prefer aisle seats.");
    expect(readBitemporalEnvelope(record.metadata as never)).toBeDefined();
  });

  it("C7 a dated fact saved with memory_remember is found by memory_search in the same run and the next run", async () => {
    const store = new InMemoryMemoryStore();
    const tools = memoryTools({ store });
    const calls: string[] = [];
    const provider: ModelProvider = {
      id: "two-step",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const toolMessages = request.messages.filter((message) => message.role === "tool");
        if (toolMessages.length === 0) return { content: "", toolCalls: [{ id: "c1", name: "memory_remember", arguments: { fact: DATED } as never }] };
        if (toolMessages.length === 1) return { content: "", toolCalls: [{ id: "c2", name: "memory_search", arguments: { query: "Cedar Hall" } as never }] };
        const last = toolMessages[toolMessages.length - 1]!;
        calls.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content));
        return { content: "done" };
      }
    } as ModelProvider;
    await runAgent(agent({ name: "C", instructions: "x", model: "two-step", tools }), "Go.", {
      providers: [provider],
      memory: store,
      run: { userId: "ada", sessionId: "same" }
    });
    expect(calls[0]).toContain("Cedar Hall");
    vi.setSystemTime(new Date("2026-11-21T12:00:00.000Z"));
    const next = await runTool(store, tools, "memory_search", { query: "Cedar Hall" }, "next");
    expect(next).toContain("Cedar Hall");
  });

  it("C8 a dated fact with replaces is returned and the replaced fact is withheld", async () => {
    const store = new InMemoryMemoryStore();
    const old = await store.put({ scope: "user", ownerId: "ada", content: "I live in Oak Hall.", tags: [], importance: 0.8 });
    vi.setSystemTime(new Date("2026-11-20T12:00:01.000Z"));
    const tools = memoryTools({ store });
    const saveResult = await runTool(store, tools, "memory_remember", { fact: DATED, replaces: [old.id] });
    expect(saveResult).toContain('"ok":true');
    vi.setSystemTime(new Date("2026-11-21T12:00:00.000Z"));
    const next = await runTool(store, tools, "memory_search", { query: "where do I live Hall" }, "next");
    expect(next).toContain("Cedar Hall");
    expect(next).not.toContain("Oak Hall");
  });
});

describe("memoryTools event-time inference on a long fact", () => {
  it("ET-CAP a fact longer than the cap with a day word is remembered unchanged and carries no envelope", async () => {
    const store = bare();
    const long = `${DATED} ${"filler words ".repeat(400)}`;
    expect(long.length).toBeGreaterThan(4096);
    const result = await runTool(store, memoryTools({ store }), "memory_remember", { fact: long });
    expect(result).toContain('"ok":true');
    const record = await saved(store, long);
    expect(record.content).toBe(long);
    expect(readBitemporalEnvelope((record.metadata ?? {}) as never)).toBeUndefined();
  });

  it("ET-CAP-CONTROL a fact at the cap with a day word still stores its envelope", async () => {
    const store = bare();
    const fact = `${DATED} ${"x".repeat(4096 - DATED.length - 1)}`;
    expect(fact.length).toBe(4096);
    await runTool(store, memoryTools({ store }), "memory_remember", { fact });
    const record = await saved(store, fact);
    expect(readBitemporalEnvelope((record.metadata ?? {}) as never)?.validFrom).toBe(EXPECTED_DAY);
  });

  it("ET-LONG a day word repeated 20000 times is remembered without blocking the event loop", async () => {
    const store = bare();
    const fact = "yesterday ".repeat(20000);
    const started = performance.now();
    const result = await runTool(store, memoryTools({ store }), "memory_remember", { fact });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result).toContain('"ok":true');
  });
});
