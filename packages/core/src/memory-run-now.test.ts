import { afterEach, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, memoryQueryNowMs } from "@omega/memory";
import { memoryTools } from "./memory-tools.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, MemoryQuery, ModelProvider } from "./types.js";

const START = "2026-11-01T23:59:00.000Z";
const LATER = "2026-11-03T00:01:00.000Z";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/** ki6 (b): one run, searches on both sides of a day boundary (context assembly, then the memory_search tool). */
async function searchNowsOfOneRun(): Promise<(string | undefined)[]> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(START));
  const store = new InMemoryMemoryStore({ embedder: null, lexical: null, selector: null, graph: false });
  await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: [], importance: 0.8 });
  const clocks: (string | undefined)[] = [];
  const search = store.search.bind(store);
  vi.spyOn(store, "search").mockImplementation((query, ...rest) => { clocks.push(query.now === undefined ? new Date(memoryQueryNowMs({})).toISOString() : query.now); return search(query, ...rest); });
  const tools = memoryTools({ store });
  const searchTool = tools.find((tool) => tool.name === "memory_search")!;
  const agent: AgentSpec = {
    id: "seats", name: "Seats", instructions: "Answer.", model: "fixture", tools: ["memory_search"],
    memory: { enabled: true, scopes: ["user"], writeUserMessages: false, writeAssistantMessages: false, retrieval: {} }
  };
  let calls = 0;
  const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() {
    calls += 1;
    if (calls > 1) return { content: "Aisle." };
    vi.setSystemTime(new Date(LATER)); // a day boundary passes before the tool's search
    return { content: "", toolCalls: [{ id: "call", name: "memory_search", arguments: { query: "aisle seats" } }] };
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(searchTool), memory: store });
  await runtime.run(agent, { input: "Which seat does Ada prefer?", userId: "ada" });
  return clocks;
}

it("passes the same `now` to every memory search one run makes", async () => {
  const nows = await searchNowsOfOneRun();
  expect(nows.length).toBeGreaterThanOrEqual(2);
  expect(new Set(nows).size).toBe(1);
  expect(nows[0]).toBe(START);
});

it("leaves the query untouched, keeps a query's own `now`, and runs one-argument searches without a bound recall", async () => {
  const { pinRecallNow } = await import("./agent-memory-recall.js");
  const seen: { query: MemoryQuery; clock: number }[] = [];
  const store = { search: async (query: MemoryQuery) => { seen.push({ query, clock: memoryQueryNowMs(query) }); return []; } } as never;
  const plain: MemoryQuery = { text: "x", scopes: ["user"] }, own: MemoryQuery = { text: "x", scopes: ["user"], now: LATER };
  await pinRecallNow(undefined, START)(store, plain);
  await pinRecallNow(undefined, START)(store, own);
  expect(seen.map((entry) => entry.query)).toEqual([plain, own]);
  expect(seen[0]!.query).toBe(plain);
  expect(seen.map((entry) => entry.clock)).toEqual([Date.parse(START), Date.parse(LATER)]);
});
