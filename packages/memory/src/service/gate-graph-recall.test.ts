/**
 * The managed memory gate's ASSOCIATIVE recall, and its containment.
 *
 * Every managed surface reaches memory through `gate.recall`, so this is the one seam where a
 * connect-the-facts capability either exists everywhere or nowhere. What is proven here:
 *
 *  1. The gate answers a question whose answer is SPLIT ACROSS memories — the recalled memory shares
 *     no wording with the query and is the oldest thing in the log, reachable only through a third
 *     memory that names both. Decay cannot do this and an embedder cannot do this.
 *  2. It does so WITHOUT loosening a single governance property. One graph index serves every scope
 *     (that is what makes it cheap), so the interesting test is not "can scope B read scope A" — the
 *     ACL check already answers that — but whether scope B's private content can move scope A's
 *     RANKING. Ranking is a read: if a foreign memory can promote one of my own memories, I learn a
 *     relation I was never granted.
 *  3. `graph: false` restores byte-identical decay/semantic recall, so the capability is auditable
 *     by comparison rather than by assertion.
 */

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/index.js";
import { createManagedMemoryGate, type ManagedMemoryGate } from "./gate.js";

const NOW = "2026-07-02T00:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const PRINCIPAL = "agent-a1";

function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

function scopeA(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
}

function scopeB(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-b2", scope: "agent", orgId: "acme", agentId: "b2" });
}

function claim(log: MemoryEventLog, scope: OmegaMemoryScopeRef, text: string, recordedAt: string): string {
  return log.append({
    kind: "claim",
    scope,
    producer: { id: `producer-${scope.id}`, source: "learning" },
    recordedAt,
    content: { text }
  }).id;
}

/** A gate over a prepared log, with `PRINCIPAL` holding read on scope A only. */
function gateOver(log: MemoryEventLog, graph: boolean): ManagedMemoryGate {
  const gate = createManagedMemoryGate({ eventLog: log, now: () => NOW, graph });
  gate.grant(scopeA(), PRINCIPAL, ["read"]);
  return gate;
}

async function recalledIds(gate: ManagedMemoryGate, query: string): Promise<readonly string[]> {
  const packed = await gate.recall({
    principalId: PRINCIPAL,
    scope: scopeA(),
    q: query,
    tokenBudget: 10_000
  });
  return packed.items.map((item) => item.citation.eventId);
}

const QUERY = "what should I know before deploying Project Vega";

describe("ManagedMemoryGate.recall — associative recall across memories", () => {
  it("recalls a memory reachable only by connecting two others, through the governed gate", async () => {
    const log = createMemoryEventLog();
    // `answer` names Helios and never names Vega; it is the OLDEST memory in the log.
    const answer = claim(log, scopeA(), "The Helios cache must be drained before any deploy.", daysAgo(30));
    // `link` is the only thing joining Vega to Helios.
    claim(log, scopeA(), "Project Vega uses the Helios cache for all reads.", daysAgo(20));
    // `noise` is the FRESHEST memory and is about nothing relevant — decay's favourite.
    const noise = claim(log, scopeA(), "The office coffee machine was replaced.", daysAgo(0));

    const withoutGraph = await recalledIds(gateOver(log, false), QUERY);
    // Baseline: pure decay puts the irrelevant-but-fresh memory ahead of the answer.
    expect(withoutGraph.indexOf(answer)).toBeGreaterThan(withoutGraph.indexOf(noise));

    const withGraph = await recalledIds(gateOver(log, true), QUERY);
    // Association reverses it: the two-hop answer now outranks the fresh noise.
    expect(withGraph.indexOf(answer)).toBeLessThan(withGraph.indexOf(noise));
  });

  it("a scope the principal cannot read cannot move the ranking of a scope it can", async () => {
    const log = createMemoryEventLog();
    const answer = claim(log, scopeA(), "The Helios cache must be drained before any deploy.", daysAgo(30));
    const noise = claim(log, scopeA(), "The office coffee machine was replaced.", daysAgo(0));
    // The ONLY memory joining Vega to Helios lives in a scope this principal was never granted.
    const foreign = claim(log, scopeB(), "Project Vega uses the Helios cache for all reads.", daysAgo(20));

    const ids = await recalledIds(gateOver(log, true), QUERY);

    // The direct leak: foreign content is absent. (The ACL check alone guarantees this.)
    expect(ids).not.toContain(foreign);
    // The SIDE CHANNEL: with the joining memory out of reach, nothing connects the query to the
    // answer, so decay order must stand exactly as if the foreign memory did not exist.
    expect(ids.indexOf(answer)).toBeGreaterThan(ids.indexOf(noise));
  });

  it("is byte-identical to the ungraphed pack when the query names nothing the graph knows", async () => {
    const log = createMemoryEventLog();
    claim(log, scopeA(), "The Helios cache must be drained before any deploy.", daysAgo(30));
    claim(log, scopeA(), "Project Vega uses the Helios cache for all reads.", daysAgo(20));
    claim(log, scopeA(), "The office coffee machine was replaced.", daysAgo(0));

    const baseline = await gateOver(log, false).recall({
      principalId: PRINCIPAL, scope: scopeA(), q: "entirely unrelated wording", tokenBudget: 10_000
    });
    const graphed = await gateOver(log, true).recall({
      principalId: PRINCIPAL, scope: scopeA(), q: "entirely unrelated wording", tokenBudget: 10_000
    });

    expect(JSON.stringify(graphed)).toBe(JSON.stringify(baseline));
  });

  it("recall stays denied for a principal with no grant, graph or not", async () => {
    const log = createMemoryEventLog();
    claim(log, scopeA(), "Project Vega uses the Helios cache for all reads.", daysAgo(20));
    const gate = createManagedMemoryGate({ eventLog: log, now: () => NOW, graph: true });

    await expect(
      gate.recall({ principalId: "stranger", scope: scopeA(), q: QUERY, tokenBudget: 10_000 })
    ).rejects.toThrow(/denied/i);
  });
});
