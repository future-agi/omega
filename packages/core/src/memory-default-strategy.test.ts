import { describe, expect, it } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "./harness-os-contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "./harness-os-memory-event-log.js";
import { createManagedMemoryGate } from "./harness-os-memory-service.js";
import { assembleContextPack } from "./contexts.js";
import {
  buildContextPack,
  InMemoryMemoryStore,
  summarizeContextPack
} from "@omega/memory/stores";
import type { AgentSpec, MemoryPolicy } from "./types.js";

/**
 * T2 — THE DEFAULT PATH. Does a NORMAL recall get the selector, without anyone hand-building a query?
 *
 * The defect this file exists to prevent from returning: `--strategy auto` measured strictly better
 * than the single composed law on every benchmark this repo runs, and no shipping caller set
 * `retrieval.strategy`. The field appeared in the memory modules, the types and the eval harness, and
 * nowhere else — so the product ran the WORSE of two measured configurations, and every number in the
 * better column was reachable only by a caller who built the query by hand.
 *
 * A unit test on `resolveMemoryStrategyRequest` cannot catch that; it was never the resolver that was
 * wrong. What was wrong was the PATH. So every assertion below goes through a real product entry
 * point, with a caller who says nothing about strategy:
 *
 *   1. `store.search`             — what every store-backed surface calls (TUI recall, `/memory
 *                                   search`, the eval harness, the chat memory tools).
 *   2. `assembleContextPack`      — the AGENT LOOP's recall. Its input is an `AgentSpec`; the only
 *                                   knob a caller has is `agent.memory`, and this asserts the default
 *                                   arrives when that knob says nothing about strategy.
 *   3. `summarizeContextPack`     — the receipt the runtime emits per turn. The named law has to
 *                                   survive into what an operator can actually read.
 *   4. `ManagedMemoryGate.recall` — the MANAGED RUNTIME's recall, a different ranking path entirely
 *                                   (decay + cosine + proximity, no keyword terms).
 *
 * And each is paired with its override, because a default nobody can locally opt out of is a fork.
 */

const NOW = "2026-07-02T00:00:00.000Z";
const PRINCIPAL = "agent-a1";

/** A set-shaped question: unambiguous enough that the classifier's pick is a fact, not a coin flip. */
const SET_QUESTION = "How many different reconciliation ledgers do we run in total?";

async function storeWithLedgers(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ graph: true, lexical: true });
  for (const content of [
    "The nightly reconciliation job writes to the ledger named ORION.",
    "The nightly reconciliation job writes to the ledger named PERSEUS.",
    "All ledger rotations happen every Monday, for every reconciliation ledger we run.",
    "Reconciliation ledgers are reviewed quarterly by the finance team."
  ]) {
    await store.put({ scope: "workspace", workspaceId: "ws-a", content, tags: ["ledger"], importance: 0.5 });
  }
  return store;
}

/** An agent whose memory policy says NOTHING about retrieval strategy — the shipping default. */
function agentWith(memory: MemoryPolicy): AgentSpec {
  return {
    id: "agent_default_path",
    name: "Default path agent",
    instructions: "Answer from memory.",
    model: "echo",
    memory
  } as AgentSpec;
}

async function packFor(store: InMemoryMemoryStore, memory: MemoryPolicy) {
  const agent = agentWith(memory);
  return assembleContextPack({
    memory: store,
    agent,
    input: { input: SET_QUESTION, workspaceId: "ws-a" },
    context: {
      runId: "run_default_path",
      traceId: "trace_default_path",
      agent,
      sessionId: "session_default_path",
      workspaceId: "ws-a"
    }
  });
}

describe("1. the store: a caller who says nothing gets the selector", () => {
  it("names a law on every result of an ordinary search", async () => {
    const store = await storeWithLedgers();
    const results = await store.search({
      text: SET_QUESTION,
      scopes: ["workspace"],
      workspaceId: "ws-a",
      retrieval: { mode: "hybrid" },
      limit: 10
    });
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      expect(result.strategy?.selection).toBe("auto");
      expect(result.strategy?.strategy).toBe("aggregate");
      // The cue is quotable: the explanation names WORDS from the query, not just a law.
      expect(result.strategy?.matched).toContain("aggregate:how many");
      expect(result.strategy?.why).toContain('strategy "aggregate"');
    }
  });

  it("names a law even with NO retrieval policy at all — the field is not the trigger", async () => {
    // The narrowest version of the defect: a caller who passes no `retrieval` object whatsoever. If
    // the default were keyed off the object's presence rather than the field's, this caller would
    // still be on the old law and the fix would be half a fix.
    const store = await storeWithLedgers();
    const results = await store.search({
      text: SET_QUESTION,
      scopes: ["workspace"],
      workspaceId: "ws-a",
      limit: 10
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.strategy?.strategy).toBe("aggregate");
  });

  it("stays overridable: `off` returns the pre-strategy shape, a name pins a law", async () => {
    const store = await storeWithLedgers();
    const base = { text: SET_QUESTION, scopes: ["workspace"] as const, workspaceId: "ws-a", limit: 10 };
    const off = await store.search({ ...base, scopes: ["workspace"], retrieval: { mode: "hybrid", strategy: "off" } });
    const pinned = await store.search({ ...base, scopes: ["workspace"], retrieval: { mode: "hybrid", strategy: "temporal" } });
    expect(off.every((result) => result.strategy === undefined)).toBe(true);
    expect(pinned.every((result) => result.strategy?.strategy === "temporal")).toBe(true);
    expect(pinned[0]?.strategy?.selection).toBe("pinned");
  });
});

describe("2. the agent loop: assembleContextPack carries the law", () => {
  it("names the law on a pack built from an agent policy that never mentions strategy", async () => {
    const store = await storeWithLedgers();
    const pack = await packFor(store, { enabled: true, scopes: ["workspace"], topK: 5 });
    expect(pack.entries.length).toBeGreaterThan(0);
    expect(pack.strategy?.strategy).toBe("aggregate");
    expect(pack.strategy?.selection).toBe("auto");
  });

  it("still names it when the policy sets OTHER retrieval knobs", async () => {
    // The realistic near-miss: an operator who tuned `mode` and weights, and therefore has a
    // `retrieval` object, but never heard of strategies. They must not be silently excluded from the
    // measured gain by having configured something adjacent.
    const store = await storeWithLedgers();
    const pack = await packFor(store, {
      enabled: true,
      scopes: ["workspace"],
      topK: 5,
      retrieval: { mode: "hybrid", entityWeight: 3, includeDiagnostics: true }
    });
    expect(pack.strategy?.strategy).toBe("aggregate");
  });

  it("honours a policy that switches the law off", async () => {
    const store = await storeWithLedgers();
    const pack = await packFor(store, {
      enabled: true,
      scopes: ["workspace"],
      topK: 5,
      retrieval: { mode: "hybrid", strategy: "off" }
    });
    expect(pack.entries.length).toBeGreaterThan(0);
    expect(pack.strategy).toBeUndefined();
  });

  it("refuses to name ONE law for results that came from different ones", async () => {
    // A pack assembled from two searches under different laws has no single answer to "which law
    // ranked this?", and a wrong explanation is worse than none — it is exactly the failure this
    // component exists to avoid.
    const store = await storeWithLedgers();
    const base = { text: SET_QUESTION, scopes: ["workspace"] as const, workspaceId: "ws-a", limit: 2 };
    const aggregate = await store.search({ ...base, scopes: ["workspace"], retrieval: { mode: "hybrid", strategy: "aggregate" } });
    const temporal = await store.search({ ...base, scopes: ["workspace"], retrieval: { mode: "hybrid", strategy: "temporal" } });
    const mixed = buildContextPack([...aggregate, ...temporal], { query: SET_QUESTION });
    expect(mixed.entries.length).toBeGreaterThan(0);
    expect(mixed.strategy).toBeUndefined();
  });
});

describe("3. the receipt: the law survives into what an operator reads", () => {
  it("puts the law, how it was chosen and the cues into summarizeContextPack", async () => {
    const store = await storeWithLedgers();
    const pack = await packFor(store, { enabled: true, scopes: ["workspace"], topK: 5 });
    const summary = summarizeContextPack(pack) as { retrieval: Record<string, unknown> };
    const strategy = summary.retrieval.strategy as Record<string, unknown> | undefined;
    expect(strategy).toBeDefined();
    expect(strategy?.name).toBe("aggregate");
    expect(strategy?.selection).toBe("auto");
    expect(strategy?.matched).toContain("aggregate:how many");
  });

  it("omits the key entirely when the law was switched off", async () => {
    const store = await storeWithLedgers();
    const pack = await packFor(store, {
      enabled: true,
      scopes: ["workspace"],
      topK: 5,
      retrieval: { mode: "hybrid", strategy: "off" }
    });
    const summary = summarizeContextPack(pack) as { retrieval: Record<string, unknown> };
    expect(Object.keys(summary.retrieval)).not.toContain("strategy");
  });
});

describe("4. the managed runtime: gate.recall gets it without being asked", () => {
  const scopeA = (): OmegaMemoryScopeRef =>
    createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });

  function seededLog(): MemoryEventLog {
    const log = createMemoryEventLog();
    for (const text of [
      "The nightly reconciliation job writes to the ledger named ORION.",
      "All ledger rotations happen every Monday for every reconciliation ledger."
    ]) {
      log.append({
        kind: "claim",
        scope: scopeA(),
        producer: { id: "producer-a1", source: "learning" },
        recordedAt: NOW,
        content: { text }
      });
    }
    return log;
  }

  it("names the law on a managed recall whose caller passed only a query", async () => {
    const gate = createManagedMemoryGate({ eventLog: seededLog(), now: () => NOW, graph: true });
    gate.grant(scopeA(), PRINCIPAL, ["read"]);
    const packed = await gate.recall({ principalId: PRINCIPAL, scope: scopeA(), q: SET_QUESTION, tokenBudget: 10_000 });
    expect(packed.items.length).toBeGreaterThan(0);
    expect(packed.strategy?.strategy).toBe("aggregate");
    expect(packed.strategy?.selection).toBe("auto");
  });

  it("honours `off` on the managed path too", async () => {
    const gate = createManagedMemoryGate({ eventLog: seededLog(), now: () => NOW, graph: true });
    gate.grant(scopeA(), PRINCIPAL, ["read"]);
    const packed = await gate.recall({
      principalId: PRINCIPAL,
      scope: scopeA(),
      q: SET_QUESTION,
      tokenBudget: 10_000,
      strategy: "off"
    });
    expect(packed.items.length).toBeGreaterThan(0);
    expect(packed.strategy).toBeUndefined();
  });

  it("names NOTHING for a query-less recall — no words, no shape, no claim", async () => {
    const gate = createManagedMemoryGate({ eventLog: seededLog(), now: () => NOW, graph: true });
    gate.grant(scopeA(), PRINCIPAL, ["read"]);
    const packed = await gate.recall({ principalId: PRINCIPAL, scope: scopeA(), tokenBudget: 10_000 });
    expect(packed.items.length).toBeGreaterThan(0);
    expect(packed.strategy).toBeUndefined();
  });
});
