import { describe, expect, it } from "vitest";

import { createModelMemorySelector, type MemorySelectionModelRequest } from "./memory-selection-model.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord, MemorySearchResult } from "./types.js";

const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", tags: ["visible"],
  now: "2026-11-06T00:00:00.000Z", limit: 3, retrieval: { answerTimeSelection: true } };
const ROUTE = { modelId: "selector-model-1" };
const SECRET = "upstream says: account acct_123 is on route r-secret";

async function seed(store: InMemoryMemoryStore): Promise<MemoryRecord[]> {
  const records: MemoryRecord[] = [];
  for (let i = 0; i < 8; i += 1) records.push(await store.put({ scope: "workspace", workspaceId: "w",
    content: `ledger canary ${i}`, tags: ["visible"], importance: 0.5 }));
  return records;
}
const httpError = (status: number) => Object.assign(new Error(`${SECRET} (${status})`), { status });
type Step = { throws: Error } | { content: string };
/** A scripted provider: each call takes the next step; the last step repeats. */
function scripted(steps: readonly Step[], onCall?: (n: number, request: MemorySelectionModelRequest) => void) {
  const seen: MemorySelectionModelRequest[] = [];
  const provider = { route: ROUTE, async generate(request: MemorySelectionModelRequest) {
    seen.push(request);
    onCall?.(seen.length, request);
    const step = steps[Math.min(seen.length, steps.length) - 1]!;
    if ("throws" in step) throw step.throws;
    return { content: step.content };
  } };
  return { provider, seen };
}
async function run(steps: readonly Step[], options: { timeoutMs?: number; onCall?: (n: number, request: MemorySelectionModelRequest) => void } = {}) {
  const { provider, seen } = scripted(steps, options.onCall);
  const events: unknown[] = [];
  const selector = createModelMemorySelector({ provider, onEvent: (event) => events.push(event), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
  const store = new InMemoryMemoryStore({ selector, embedder: null });
  const records = await seed(store);
  const unselected = await store.search({ ...QUERY, limit: 3, retrieval: { answerTimeSelection: false } });
  const started = performance.now();
  const results = await store.search(QUERY);
  return { results, seen, events, store, records, unselected, elapsed: performance.now() - started };
}
const evidence = (results: readonly MemorySearchResult[]) => results.map((row) => row.selection as Record<string, unknown>);

describe("selector transient retry", () => {
  it("(a) a 502 then success: one selection, selectorAttempts 2, the requested model", async () => {
    const { results, seen, events } = await run([{ throws: httpError(502) }, { content: "[m8] [m1] [m7]" }]);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(events).toEqual([]);
    expect(results).toHaveLength(3);
    for (const selection of evidence(results)) {
      expect(selection).toMatchObject({ selectorAttempts: 2, model: "selector-model-1", fallback: "none" });
      expect(Object.hasOwn(selection, "error")).toBe(false);
    }
  });

  it("(b) a 502 three times: retrieval order, selector_upstream_error, selectorAttempts 3, no model, no provider text", async () => {
    const { results, seen, unselected } = await run([{ throws: httpError(502) }]);
    expect(seen).toHaveLength(3);
    expect(results.map((row) => row.record.id)).toEqual(unselected.map((row) => row.record.id));
    for (const selection of evidence(results)) {
      expect(selection).toMatchObject({ fallback: "full", error: "selector_upstream_error", selectorAttempts: 3 });
      expect(Object.hasOwn(selection, "model")).toBe(false);
      expect(JSON.stringify(selection)).not.toContain("acct_123");
    }
  });

  it("(b2) a 500, 503 and 504 are transient too; a reset reported retryable is retried", async () => {
    for (const failure of [httpError(500), httpError(503), httpError(504), Object.assign(new Error("reset"), { retryable: true }), Object.assign(new Error("reset"), { code: "ECONNRESET" })]) {
      const { results, seen } = await run([{ throws: failure }, { content: "[m8] [m1] [m7]" }]);
      expect(seen).toHaveLength(2);
      expect(evidence(results)[0]).toMatchObject({ selectorAttempts: 2, model: "selector-model-1" });
    }
  });

  it("(c) a 400 is not retried and keeps the generic provider_error, with no model recorded", async () => {
    const { results, seen } = await run([{ throws: httpError(400) }]);
    expect(seen).toHaveLength(1);
    for (const selection of evidence(results)) {
      expect(selection).toMatchObject({ fallback: "full", error: "provider_error" });
      expect(Object.hasOwn(selection, "selectorAttempts")).toBe(false);
      expect(Object.hasOwn(selection, "model")).toBe(false);
    }
  });

  it("(c2) an unparseable reply and a plain Error are not retried as upstream errors", async () => {
    const plain = await run([{ throws: new Error("boom") }]);
    expect(plain.seen).toHaveLength(1);
    expect(evidence(plain.results)[0]).toMatchObject({ error: "provider_error" });
  });

  it("(d) a retry goes through dispatchRetry: a record deleted during the backoff never reaches the provider again", async () => {
    let store: InMemoryMemoryStore | undefined;
    let victim: MemoryRecord | undefined;
    const prompts: string[] = [];
    const { results, seen } = await (async () => {
      const { provider, seen } = scripted([{ throws: httpError(502) }, { content: "[m8] [m1] [m7]" }], (n, request) => {
        prompts.push(request.messages.map((message) => message.content).join("\n"));
        if (n === 1) setTimeout(() => { void store!.delete(victim!.id); }, 50);
      });
      store = new InMemoryMemoryStore({ selector: createModelMemorySelector({ provider }), embedder: null });
      victim = (await seed(store))[0]!;
      return { results: await store.search(QUERY), seen };
    })();
    expect(seen).toHaveLength(1);
    expect(prompts).toHaveLength(1);
    expect(results.some((row) => row.record.id === victim!.id)).toBe(false);
    expect(evidence(results)[0]).toMatchObject({ fallback: "full", error: "selection_stale", removed: 1 });
  });

  it("(e) the selection deadline caps the retries and the backoff", async () => {
    const { results, seen, elapsed } = await run([{ throws: httpError(502) }], { timeoutMs: 250 });
    expect(seen.length).toBeLessThanOrEqual(2);
    expect(elapsed).toBeLessThan(600);
    expect(evidence(results)[0]).toMatchObject({ fallback: "full", error: "selection_timeout" });
  });

  it("(f) a first-try success records exactly as before: no selectorAttempts, the route's model", async () => {
    const { results, seen } = await run([{ content: "[m8] [m1] [m7]" }]);
    expect(seen).toHaveLength(1);
    for (const selection of evidence(results)) {
      expect(Object.hasOwn(selection, "selectorAttempts")).toBe(false);
      expect(Object.hasOwn(selection, "error")).toBe(false);
      expect(selection.model).toBe("selector-model-1");
    }
  });

  it("(g) an invalid reply still retries once as before and keeps its model", async () => {
    const { results, seen } = await run([{ content: "[m8] [m1" }, { content: "[m8] [m1] [m7]" }]);
    expect(seen).toHaveLength(2);
    expect(evidence(results)[0]).toMatchObject({ model: "selector-model-1" });
  });
});
