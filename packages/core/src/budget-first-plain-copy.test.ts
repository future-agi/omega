import { types } from "node:util";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryQuery, MemoryRecord } from "./types.js";

// An own budgetFirstRecall key (ON or an explicit OFF false) is assembly-only and is masked from the
// store query. For an all-data policy the masked copy must be a PLAIN object, not a Proxy: a store
// that structuredClones its query, or rejects proxies, must keep working exactly as it did before
// budget-first existed. An accessor policy keeps the lazy path: its getter is never run eagerly.
const identity = { workspaceId: "w", userId: "u", orgId: "o", sessionId: "s" };

class CloningStore extends InMemoryMemoryStore {
  readonly queries: MemoryQuery[] = [];
  readonly retrievals: unknown[] = [];
  readonly rejected: string[] = [];
  override async search(query: MemoryQuery, selection?: Parameters<InMemoryMemoryStore["search"]>[1]) {
    // Must hold BEFORE cloning: a proxied retrieval is rejected here, as snapshotPackData does.
    if (types.isProxy(query.retrieval)) {
      this.rejected.push("proxied retrieval policy");
      throw new TypeError("proxied retrieval policy");
    }
    this.retrievals.push(query.retrieval);
    this.queries.push(structuredClone(query));
    return super.search(query, selection);
  }
}

function spec(retrieval: Record<string, unknown>): AgentSpec {
  return { id: "plain-copy", name: "Plain copy", model: "host", instructions: "Answer from memory.",
    memory: { enabled: true, scopes: ["workspace"], topK: 2, contextBudget: 1200, retrieval: retrieval as never } };
}
async function seeded<T extends InMemoryMemoryStore>(store: T): Promise<T> {
  await store.put({ scope: "workspace", workspaceId: "w", orgId: "o", content: "orbit ledger note", tags: [], importance: 0.5 } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
  return store;
}

// Direct assembly: the store receives the masked policy itself (no run-bound recall copy in between).
async function run(retrieval: Record<string, unknown>) {
  const store = await seeded(new CloningStore({ embedder: null, lexical: false }));
  const agent = spec(retrieval);
  await assembleContextPack({ agent, memory: store, input: { input: "orbit ledger", workspaceId: "w", orgId: "o" },
    context: { agent, sessionId: "s", runId: "r", traceId: "t", workspaceId: "w" } });
  // Recall swallows a store error; assert the store accepted the query rather than rejecting it.
  expect(store.rejected).toEqual([]);
  expect(store.queries.length).toBeGreaterThan(0);
  return store;
}

describe("budget-first masking passes a plain data copy to the store", () => {
  for (const flag of [false, true]) {
    it(`own data budgetFirstRecall: ${flag} with all-data fields reaches the store as a plain, cloneable copy`, async () => {
      const retrieval = { mode: "keyword", budgetFirstRecall: flag, lexicalWeight: 0.4 };
      Object.defineProperty(retrieval, "hidden", { value: "kept", enumerable: false, writable: true, configurable: true });
      const store = await run(retrieval);
      for (const [index, seen] of store.retrievals.entries()) {
        expect(types.isProxy(seen)).toBe(false);
        const policy = seen as Record<string, unknown>;
        expect(Object.hasOwn(policy, "budgetFirstRecall")).toBe(false);
        expect(Object.getPrototypeOf(policy)).toBe(Object.prototype);
        // Own keys in order, enumerability preserved, budgetFirstRecall removed.
        expect(Reflect.ownKeys(policy)).toEqual(["mode", "lexicalWeight", "hidden"]);
        expect(Object.keys(policy)).toEqual(["mode", "lexicalWeight"]);
        expect(Object.getOwnPropertyDescriptor(policy, "hidden")).toEqual({ value: "kept", enumerable: false, writable: true, configurable: true });
        expect(store.queries[index]!.retrieval).toEqual({ mode: "keyword", lexicalWeight: 0.4 });
      }
      // The caller's own policy is not mutated.
      expect(retrieval.budgetFirstRecall).toBe(flag);
    });
  }

  it("a null-prototype all-data policy keeps its null prototype", async () => {
    const retrieval = Object.assign(Object.create(null) as Record<string, unknown>, { mode: "keyword", budgetFirstRecall: false });
    const store = await run(retrieval);
    for (const seen of store.retrievals) {
      expect(types.isProxy(seen)).toBe(false);
      expect(Object.getPrototypeOf(seen)).toBe(null);
      expect(Reflect.ownKeys(seen as object)).toEqual(["mode"]);
    }
  });

  it("an agent run with a cloning, proxy-rejecting store does not throw and never sees budgetFirstRecall", async () => {
    for (const flag of [false, true]) {
      const store = await seeded(new CloningStore({ embedder: null, lexical: false }));
      const agent = spec({ mode: "keyword", budgetFirstRecall: flag, lexicalWeight: 0.4 });
      const app = createOmega({ providers: [functionModel({ id: "host", respond: () => "answer" })], memory: store, agents: [agent], defaultAgent: agent.id });
      await app.run("orbit ledger", identity);
      expect(store.rejected).toEqual([]);
      expect(store.queries.length).toBeGreaterThan(0);
      for (const query of store.queries) {
        expect(Object.hasOwn(query.retrieval ?? {}, "budgetFirstRecall")).toBe(false);
        expect(query.retrieval).toMatchObject({ mode: "keyword", lexicalWeight: 0.4 });
      }
    }
  });

  it("control: a policy with an accessor field never runs the getter eagerly", async () => {
    for (const flag of [false, true]) {
      let reads = 0;
      const retrieval: Record<string, unknown> = { mode: "keyword", budgetFirstRecall: flag };
      Object.defineProperty(retrieval, "lexicalWeight", { get: () => { reads += 1; return 0.4; }, enumerable: false, configurable: true });
      const seen: unknown[] = [];
      // This store does not clone; it records what reached it and checks the getter has not run yet.
      const store = await seeded(new (class extends InMemoryMemoryStore {
        override async search(query: MemoryQuery, selection?: Parameters<InMemoryMemoryStore["search"]>[1]) {
          seen.push(query.retrieval);
          expect(reads).toBe(0);
          expect(Object.hasOwn(query.retrieval ?? {}, "budgetFirstRecall")).toBe(false);
          return super.search(query, selection);
        }
      })({ embedder: null, lexical: false }));
      const agent = spec(retrieval);
      await assembleContextPack({ agent, memory: store, input: { input: "orbit ledger", workspaceId: "w", orgId: "o" },
        context: { agent, sessionId: "s", runId: "r", traceId: "t", workspaceId: "w" } });
      expect(seen).toHaveLength(1);
    }
  });
});
