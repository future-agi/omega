/**
 * Graph-boosted recall (memory-read × memory-graph): proves the ASSOCIATIVE path is a strict,
 * backward-compatible, governance-preserving addition to the pack.
 *
 * The capability under test is the one neither decay nor an embedder can produce: a memory that
 * shares no wording with the query and is not fresh, reached because a THIRD memory connects it to
 * something the query names. The three containment properties are tested alongside it, because an
 * association layer that can widen a candidate set or resurrect suppressed content is not a feature —
 * it is an ACL bypass with a ranking function attached.
 */

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, type MemoryEvent, type MemoryEventLog } from "../event-log/index.js";
import { createMemoryGraphIndex } from "../graph/index.js";
import { memoryEventGraphSources } from "../graph/sources.js";
import { packContext } from "./packer.js";
import { packContextWithRecall } from "./recall.js";

const NOW = "2026-07-02T00:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

function scope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
}

function producer() {
  return { id: "worker-1", source: "learning" as const, agentId: "a1" };
}

function claim(log: MemoryEventLog, text: string, recordedAt: string): MemoryEvent {
  return log.append({ kind: "claim", scope: scope(), producer: producer(), recordedAt, content: { text } });
}

/**
 * A pack's CONTENT — everything except the named-law label.
 *
 * The label is a statement ABOUT the pack, not part of it: since the retrieval law defaults to
 * `"auto"`, every recall carrying a query reports which of the five laws was selected. The
 * backward-compatibility law this file tests is about the pack's CONTENT — its items, their order,
 * the drops and the budget arithmetic — so it is asserted on the content, and the label is asserted
 * separately and explicitly. Stripping it silently would hide a real change; asserting the whole
 * object would conflate "the ranking moved" with "the ranking is now named".
 */
function packContent(packed: Awaited<ReturnType<typeof packContextWithRecall>>): unknown {
  const { strategy: _strategy, ...content } = packed;
  return content;
}

/**
 * The chain the test turns on:
 *   - `link`   names Vega AND Helios — it is the only thing joining them;
 *   - `answer` names only Helios, never Vega, and is the OLDEST memory in the log;
 *   - `noise`  is the freshest memory and is about nothing relevant.
 * A query about Vega must reach `answer`, which requires two hops through `link`.
 */
function chainLog(): {
  log: MemoryEventLog;
  linkId: string;
  answerId: string;
  noiseId: string;
  candidates: readonly MemoryEvent[];
} {
  const log = createMemoryEventLog();
  const answer = claim(log, "The Helios cache must be drained before any deploy.", daysAgo(30));
  const link = claim(log, "Project Vega uses the Helios cache for all reads.", daysAgo(20));
  const noise = claim(log, "The office coffee machine was replaced.", daysAgo(0));
  return { log, linkId: link.id, answerId: answer.id, noiseId: noise.id, candidates: [answer, link, noise] };
}

async function indexOf(log: MemoryEventLog) {
  const index = createMemoryGraphIndex();
  await index.ingest(memoryEventGraphSources(log.list() as readonly MemoryEvent[]));
  return index;
}

describe("packContextWithRecall — associative re-ranking", () => {
  it("reaches a memory that shares no wording with the query and is the oldest in the log", async () => {
    const { log, answerId, noiseId, candidates } = chainLog();

    // Baseline: decay puts the freshest (irrelevant) memory first and the answer last.
    const decayOnly = packContext(candidates, { tokenBudget: 10_000, now: NOW, log });
    expect(decayOnly.items[0]?.citation.eventId).toBe(noiseId);
    expect(decayOnly.items.at(-1)?.citation.eventId).toBe(answerId);

    const relational = await packContextWithRecall(candidates, {
      tokenBudget: 10_000,
      now: NOW,
      log,
      graph: await indexOf(log),
      query: "what should I know before deploying Project Vega"
    });

    // The answer is now ranked above the fresher, unrelated memory — reached only via the link memory.
    const ranked = relational.items.map((item) => item.citation.eventId);
    expect(ranked.indexOf(answerId)).toBeLessThan(ranked.indexOf(noiseId));
  });

  it("packs identical CONTENT to the decay-only pack when no graph is supplied, and names the law that ran", async () => {
    const { log, candidates } = chainLog();
    const options = { tokenBudget: 10_000, now: NOW, log } as const;
    const baseline = packContext(candidates, options);
    const viaRecall = await packContextWithRecall(candidates, { ...options, query: "Project Vega" });
    expect(JSON.stringify(packContent(viaRecall))).toBe(JSON.stringify(baseline));
    // …and the recall says WHICH law it ran under, which the raw packer cannot know.
    expect(viaRecall.strategy?.selection).toBe("auto");
    expect(viaRecall.strategy?.why).toContain(`strategy "${viaRecall.strategy?.strategy}"`);
  });

  it("is byte-identical — label included — to the decay-only pack when the law is switched OFF", async () => {
    // The escape hatch, on this path too. `strategy: "off"` has to give back the pre-strategy OBJECT,
    // not merely the pre-strategy ordering: a caller who hashes or diffs archived packs is broken by
    // an extra key just as surely as by a reordering.
    const { log, candidates } = chainLog();
    const options = { tokenBudget: 10_000, now: NOW, log } as const;
    const baseline = packContext(candidates, options);
    const off = await packContextWithRecall(candidates, { ...options, query: "Project Vega", strategy: "off" });
    expect(JSON.stringify(off)).toBe(JSON.stringify(baseline));
    expect(Object.keys(off)).not.toContain("strategy");
  });

  it("leaves decay order untouched when the query names nothing the graph knows", async () => {
    const { log, candidates } = chainLog();
    const options = { tokenBudget: 10_000, now: NOW, log } as const;
    const baseline = packContext(candidates, options);
    const unmatched = await packContextWithRecall(candidates, {
      ...options,
      graph: await indexOf(log),
      query: "entirely unrelated wording"
    });
    expect(JSON.stringify(packContent(unmatched))).toBe(JSON.stringify(baseline));
  });

  it("cannot WIDEN the candidate set: an event the graph reached but the caller did not admit stays out", async () => {
    const { log, answerId, linkId, candidates } = chainLog();
    const graph = await indexOf(log);

    // The caller's selection (an ACL-filtered scope query, in production) omits the answer entirely.
    const admitted = candidates.filter((event) => event.id !== answerId);
    const packed = await packContextWithRecall(admitted, {
      tokenBudget: 10_000,
      now: NOW,
      log,
      graph,
      query: "Project Vega"
    });

    const ids = packed.items.map((item) => item.citation.eventId);
    expect(ids).not.toContain(answerId);
    expect(ids).toContain(linkId);
  });

  it("cannot traverse through an event the caller was never admitted to read", async () => {
    // The cross-scope side channel. One index serves many scopes (that is the point of a shared
    // projection), so containment cannot rest on WHAT the index holds — it must rest on what the
    // caller may traverse. Here the ONLY memory joining Vega to Helios belongs to another scope and
    // is absent from this caller's ACL-filtered candidates. It is not deleted and not redacted, so
    // the tombstone gate says nothing about it.
    //
    // If the walk may still pass through it, scope A's ranking becomes a function of scope B's
    // private content: an observer in A learns that "Vega relates to Helios" — a fact held only in B —
    // by watching which of their OWN memories get promoted. Ranking is a read.
    const log = createMemoryEventLog();
    const answer = claim(log, "The Helios cache must be drained before any deploy.", daysAgo(30));
    const noise = claim(log, "The office coffee machine was replaced.", daysAgo(0));
    const foreign = log.append({
      kind: "claim",
      scope: createMemoryScopeRef({ id: "scope-agent-b2", scope: "agent", orgId: "other", agentId: "b2" }),
      producer: { id: "worker-2", source: "learning" as const, agentId: "b2" },
      recordedAt: daysAgo(20),
      content: { text: "Project Vega uses the Helios cache for all reads." }
    });

    const graph = createMemoryGraphIndex();
    await graph.ingest(memoryEventGraphSources(log.list() as readonly MemoryEvent[]));

    // This caller's admitted set — what an ACL-filtered scope selection would hand the packer.
    const admitted = [answer, noise];
    const packed = await packContextWithRecall(admitted, {
      tokenBudget: 10_000,
      now: NOW,
      log,
      graph,
      query: "what should I know before deploying Project Vega"
    });

    const ids = packed.items.map((item) => item.citation.eventId);
    expect(ids).not.toContain(foreign.id);
    // Decay order must be UNTOUCHED: with the joining memory outside this caller's reach, nothing
    // connects the query to the answer, so the answer stays below the fresher, irrelevant memory.
    expect(ids.indexOf(answer.id)).toBeGreaterThan(ids.indexOf(noise.id));
  });

  it("cannot resurrect a redacted memory, nor traverse through it", async () => {
    const { log, linkId, answerId, noiseId, candidates } = chainLog();
    // Redact the ONLY memory joining Vega to Helios. The answer must become unreachable, otherwise a
    // redacted memory keeps leaking the association it established.
    log.append({ kind: "redact", scope: scope(), producer: producer(), targetEventId: linkId, reason: "test" });

    const packed = await packContextWithRecall(candidates, {
      tokenBudget: 10_000,
      now: NOW,
      log,
      graph: await indexOf(log),
      query: "what should I know before deploying Project Vega"
    });

    // Decay order is restored: nothing was promoted, because nothing was reachable.
    const ranked = packed.items.map((item) => item.citation.eventId);
    expect(ranked.indexOf(answerId)).toBeGreaterThan(ranked.indexOf(noiseId));
  });
});
