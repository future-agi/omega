/**
 * L56b FIX2 (review #2164 R1-R3): the reply gate protects the caller's result window under answer-time selection,
 * and the explanation and the exported planner never run the opt-in accessors or launder them into own data.
 */
import { describe, expect, it, vi } from "vitest";
import { explainMemoryRecall } from "./memory-explain.js";
import type { MemorySelector } from "./memory-selection.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { planMemoryRetrieval } from "./strategy/plan.js";
import type { MemoryRetrievalPolicy } from "./types.js";

const KEYS = ["replyQueryGate", "gistBlend"] as const;
const throwing = () => { throw new Error("opt-in accessor invoked"); };

describe("L56b FIX2 R3: the exported planner never runs the opt-in accessors", () => {
  it.each(KEYS)("%s: a throwing or true getter is not run and not laundered into plan.policy", (key) => {
    for (const get of [throwing, () => true]) {
      const policy = Object.defineProperty({ mode: "hybrid" }, key, { get, enumerable: true }) as MemoryRetrievalPolicy;
      const plan = planMemoryRetrieval("How many different doctors did I visit?", policy, "auto") as unknown as { policy: Record<string, unknown> };
      expect(Object.hasOwn(plan.policy, key)).toBe(false);
    }
    const own = planMemoryRetrieval("How many different doctors did I visit?", { [key]: true } as MemoryRetrievalPolicy, "auto") as unknown as { policy: Record<string, unknown> };
    expect(own.policy[key]).toBe(true);
  });
});

describe("L56b FIX2 R2: the explanation runs the caller's recall without running opt-in accessors", () => {
  it.each(KEYS)("%s: accessor dropped unread; non-enumerable own data kept", async (key) => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ scope: "workspace", workspaceId: "w", content: "zephyr observatory notes", tags: [], importance: 0.5 });
    const seen: Array<Record<string, unknown>> = [];
    const search = store.search.bind(store);
    vi.spyOn(store, "search").mockImplementation(async (query, ...rest) => {
      seen.push(query.retrieval as unknown as Record<string, unknown>);
      return search(query, ...rest);
    });
    const accessor = Object.defineProperty({ mode: "keyword" }, key, { get: throwing, enumerable: true }) as MemoryRetrievalPolicy;
    await expect(explainMemoryRecall(store, { text: "zephyr", scopes: ["workspace"], workspaceId: "w", retrieval: accessor })).resolves.toBeDefined();
    expect(Object.hasOwn(seen.at(-1)!, key)).toBe(false);
    expect(seen.at(-1)!["includeDiagnostics"]).toBe(true);
    const hidden = Object.defineProperty({ mode: "keyword" }, key, { value: true, enumerable: false }) as MemoryRetrievalPolicy;
    await explainMemoryRecall(store, { text: "zephyr", scopes: ["workspace"], workspaceId: "w", retrieval: hidden });
    expect(Object.getOwnPropertyDescriptor(seen.at(-1)!, key)?.value).toBe(true);
  });
});

describe("L56b FIX2 R1: the reply gate window is the caller's limit, not the selection pool", () => {
  it("a failed selector over a deep pool returns the same gated rows as the plain gated search", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    for (const content of [
      "Ari: Where is the zephyr observatory?", "Bo: The zephyr observatory is near the coast.",
      "zephyr calendar ready", "zephyr dinner at seven", "zephyr train timetable", "zephyr bus timetable",
      "zephyr ferry timetable", "zephyr tram timetable"
    ]) await store.put({ scope: "workspace", workspaceId: "w", sessionId: "s", content, tags: [], importance: 0.5 });
    const failing: MemorySelector = { id: "failing", async select() { return { text: "", error: "provider_error" }; } };
    const base = { text: "zephyr observatory", scopes: ["workspace"], workspaceId: "w", limit: 3 } as const;
    const gated = { strategy: "off", replyPromotion: true, replyQueryGate: true } as MemoryRetrievalPolicy;
    const plain = await store.search({ ...base, retrieval: gated });
    const selected = await store.search({ ...base, retrieval: { ...gated, answerTimeSelection: true, selectionPool: 20 } }, { selector: failing });
    expect(selected.map((row) => row.record.id)).toEqual(plain.map((row) => row.record.id));
  });
});
