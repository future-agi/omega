/**
 * Direct tests for packContext: the token budget at its boundary, decay order, citations that always ship,
 * redaction-completeness, determinism and the fail-closed input checks.
 */
import { describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, type MemoryEvent, type MemoryEventLog } from "../event-log/index.js";
import { buildCitation, renderCitation } from "./citation.js";
import { packContext } from "./packer.js";
import { OMEGA_MEMORY_PACK_PROTOCOL } from "./types.js";

const NOW = "2026-07-02T00:00:00.000Z";
const DAY_MS = 86_400_000;
const daysAgo = (d: number): string => new Date(Date.parse(NOW) - d * DAY_MS).toISOString();
const scope = createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
const producer = { id: "worker-1", source: "learning" as const, agentId: "a1" };

function claim(log: MemoryEventLog, text: string, recordedAt = NOW, tags?: string[]): MemoryEvent {
  return log.append({ kind: "claim", scope, producer, recordedAt, content: { text }, ...(tags ? { tags } : {}) });
}
const cost = (e: MemoryEvent, text: string): number =>
  Math.max(1, Math.ceil((text.length + renderCitation(buildCitation(e)).length) / 4));

function expectFail(fn: () => unknown, code: string): void {
  let error: unknown;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(error, `expected ${code}`).toBeDefined();
  expect(JSON.stringify(error) + String((error as Error).message) + String((error as { code?: string }).code)).toContain(code);
}

describe("packContext token budget", () => {
  it("packs an item whose cost equals the budget exactly and drops one that is a token over", () => {
    const log = createMemoryEventLog();
    const e = claim(log, "a".repeat(40));
    const price = cost(e, "a".repeat(40));
    const exact = packContext([e], { tokenBudget: price, now: NOW, log });
    expect(exact.items).toHaveLength(1);
    expect(exact.tokensUsed).toBe(price);
    const under = packContext([e], { tokenBudget: price - 1, now: NOW, log });
    expect(under.items).toHaveLength(0);
    expect(under.dropped).toEqual([{ eventId: e.id, reason: "budget" }]);
  });

  it("drops over-budget items whole (never truncated) and still packs a later, smaller one", () => {
    const log = createMemoryEventLog();
    const big = claim(log, "B".repeat(2000), NOW);
    const small = claim(log, "tiny fact", daysAgo(1));
    const pack = packContext([big, small], { tokenBudget: 100, now: NOW, log });
    expect(pack.items.map((i) => i.content)).toEqual(["tiny fact"]);
    expect(pack.dropped).toEqual([{ eventId: big.id, reason: "budget" }]);
    for (const item of pack.items) expect(item.content).not.toMatch(/B{3}/);
  });

  it("never exceeds the budget, and every candidate lands in items or dropped (property loop)", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const log = createMemoryEventLog();
      const events = Array.from({ length: 1 + (seed % 9) }, (_, i) => claim(log, "x".repeat(((seed * 31 + i * 17) % 400) + 1), daysAgo((seed + i) % 20)));
      const budget = (seed * 13) % 300 + 1;
      const pack = packContext(events, { tokenBudget: budget, now: NOW, log });
      expect(pack.tokensUsed).toBeLessThanOrEqual(budget);
      expect(pack.items.length + pack.dropped.length).toBe(events.length);
      const ids = new Set([...pack.items.map((i) => i.citation.eventId), ...pack.dropped.map((d) => d.eventId)]);
      expect(ids.size).toBe(events.length);
    }
  });

  it("an item never costs zero tokens", () => {
    const log = createMemoryEventLog();
    const e = { ...claim(log, "x"), content: undefined } as unknown as MemoryEvent;
    // a content-less candidate fails closed rather than packing for free
    expectFail(() => packContext([e], { tokenBudget: 1000, now: NOW, log }), "MEMREAD_NOT_CONTENT");
    const one = claim(log, "z");
    expect(packContext([one], { tokenBudget: 1000, now: NOW, log }).tokensUsed).toBeGreaterThanOrEqual(1);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])("rejects tokenBudget %s", (budget) => {
    const log = createMemoryEventLog();
    expectFail(() => packContext([], { tokenBudget: budget, now: NOW, log }), "MEMREAD_INVALID_BUDGET");
  });
});

describe("packContext order and determinism", () => {
  it("fresh memories rank before old ones; the older one is cheaper to forget", () => {
    const log = createMemoryEventLog();
    const old = claim(log, "old", daysAgo(60));
    const fresh = claim(log, "fresh", daysAgo(0));
    const mid = claim(log, "mid", daysAgo(10));
    const pack = packContext([old, fresh, mid], { tokenBudget: 10_000, now: NOW, log });
    expect(pack.items.map((i) => i.content)).toEqual(["fresh", "mid", "old"]);
  });

  it("the pack is a function of the candidate SET, not of arrival order, and repeats byte for byte", () => {
    const log = createMemoryEventLog();
    const events = [claim(log, "a", NOW), claim(log, "b", NOW), claim(log, "c", NOW), claim(log, "d", daysAgo(3))];
    const forward = packContext(events, { tokenBudget: 10_000, now: NOW, log });
    const reversed = packContext([...events].reverse(), { tokenBudget: 10_000, now: NOW, log });
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
    expect(JSON.stringify(packContext(events, { tokenBudget: 10_000, now: NOW, log }))).toBe(JSON.stringify(forward));
    // ties on score break on seq ascending
    expect(forward.items.slice(0, 3).map((i) => i.content)).toEqual(["a", "b", "c"]);
    expect(forward.protocol).toBe(OMEGA_MEMORY_PACK_PROTOCOL);
    expect(forward.packedAt).toBe(NOW);
    expect(forward.tokenBudget).toBe(10_000);
  });

  it("a stale floor drops a faded memory as 'stale' and keeps the rest", () => {
    const log = createMemoryEventLog();
    const fresh = claim(log, "fresh", NOW);
    const ancient = claim(log, "ancient", daysAgo(400));
    const pack = packContext([fresh, ancient], { tokenBudget: 10_000, now: NOW, log, staleScoreFloor: 0.1 });
    expect(pack.items.map((i) => i.content)).toEqual(["fresh"]);
    expect(pack.dropped).toEqual([{ eventId: ancient.id, reason: "stale" }]);
    // the default floor only reorders: nothing is hidden
    expect(packContext([fresh, ancient], { tokenBudget: 10_000, now: NOW, log }).items).toHaveLength(2);
  });

  it("rejects a negative or non-finite staleScoreFloor", () => {
    const log = createMemoryEventLog();
    expectFail(() => packContext([], { tokenBudget: 10, now: NOW, log, staleScoreFloor: -0.1 }), "MEMREAD_INVALID_CONFIG");
    expectFail(() => packContext([], { tokenBudget: 10, now: NOW, log, staleScoreFloor: Number.NaN }), "MEMREAD_INVALID_CONFIG");
  });

  it("relational proximity can lift an older memory above a fresher one, and bad proximity values add nothing", () => {
    const log = createMemoryEventLog();
    const older = claim(log, "older", daysAgo(20));
    const newer = claim(log, "newer", daysAgo(0));
    const lifted = packContext([older, newer], {
      tokenBudget: 10_000, now: NOW, log,
      relational: { proximity: new Map([[older.id, 1]]), weight: 5 }
    });
    expect(lifted.items.map((i) => i.content)).toEqual(["older", "newer"]);
    const junk = packContext([older, newer], {
      tokenBudget: 10_000, now: NOW, log,
      relational: { proximity: new Map([[older.id, -3], [newer.id, Number.NaN]]), weight: 5 }
    });
    expect(JSON.stringify(junk)).toBe(JSON.stringify(packContext([older, newer], { tokenBudget: 10_000, now: NOW, log })));
  });
});

describe("packContext citations", () => {
  it("every packed item carries a citation naming its id, producer, tier and tags, and the budget prices it", () => {
    const log = createMemoryEventLog();
    const e = claim(log, "fact", NOW, ["billing"]);
    const pack = packContext([e], { tokenBudget: 10_000, now: NOW, log });
    expect(pack.items[0]!.citation).toMatchObject({ eventId: e.id, producedBy: "worker-1", tier: "unverified", at: NOW });
    expect(pack.items[0]!.citation.sourceRefs).toContain("tag:billing");
    expect(pack.tokensUsed).toBe(cost(e, "fact"));
    expect(pack.tokensUsed).toBeGreaterThan(Math.ceil("fact".length / 4));
  });

  it("structured data is serialised after the text, deterministically", () => {
    const log = createMemoryEventLog();
    const e = log.append({ kind: "claim", scope, producer, recordedAt: NOW, content: { text: "t", data: { k: 1 } } });
    expect(packContext([e], { tokenBudget: 10_000, now: NOW, log }).items[0]!.content).toBe('t\n{"k":1}');
  });
});

describe("packContext redaction-completeness", () => {
  it("a delete or redact made after the first pack is honoured by the next pack, and content never appears", () => {
    const log = createMemoryEventLog();
    const keep = claim(log, "keep me");
    const gone = claim(log, "TOP-SECRET-DELETED");
    const hidden = claim(log, "TOP-SECRET-REDACTED");
    expect(packContext([keep, gone, hidden], { tokenBudget: 10_000, now: NOW, log }).items).toHaveLength(3);

    log.append({ kind: "delete", scope, producer, targetEventId: gone.id, reason: "user asked" });
    log.append({ kind: "redact", scope, producer, targetEventId: hidden.id, reason: "pii" });
    const pack = packContext([keep, gone, hidden], { tokenBudget: 10_000, now: NOW, log });
    expect(pack.items.map((i) => i.content)).toEqual(["keep me"]);
    expect(pack.dropped).toEqual(
      expect.arrayContaining([{ eventId: gone.id, reason: "tombstoned" }, { eventId: hidden.id, reason: "redacted" }])
    );
    expect(JSON.stringify(pack)).not.toContain("TOP-SECRET");
  });

  it("never reads content for a redacted candidate (a throwing getter proves it)", () => {
    const log = createMemoryEventLog();
    const e = claim(log, "x");
    const trap = { ...e, get content(): never { throw new Error("content was read"); } } as unknown as MemoryEvent;
    const port = { isDeleted: () => false, isRedacted: () => true, effectiveTier: () => undefined };
    expect(packContext([trap], { tokenBudget: 100, now: NOW, log: port }).dropped).toEqual([{ eventId: e.id, reason: "redacted" }]);
  });

  it("a deleted event that is also redacted is reported as tombstoned (delete outranks redact)", () => {
    const log = createMemoryEventLog();
    const e = claim(log, "x");
    const port = { isDeleted: () => true, isRedacted: () => true, effectiveTier: () => undefined };
    expect(packContext([e], { tokenBudget: 100, now: NOW, log: port }).dropped).toEqual([{ eventId: e.id, reason: "tombstoned" }]);
  });
});

describe("packContext fails closed on bad input", () => {
  it("rejects control events, duplicates, a missing or partial log port and a bad clock", () => {
    const log = createMemoryEventLog();
    const e = claim(log, "x");
    const del = log.append({ kind: "delete", scope, producer, targetEventId: e.id, reason: "r" });
    expectFail(() => packContext([del], { tokenBudget: 10, now: NOW, log }), "MEMREAD_NOT_CONTENT");
    expectFail(() => packContext([e, e], { tokenBudget: 10, now: NOW, log }), "MEMREAD_DUPLICATE_CANDIDATE");
    expectFail(() => packContext([e], { tokenBudget: 10, now: NOW, log: undefined as never }), "MEMREAD_INVALID_PORT");
    expectFail(() => packContext([e], { tokenBudget: 10, now: NOW, log: { isDeleted: () => false } as never }), "MEMREAD_INVALID_PORT");
    expect(() => packContext([e], { tokenBudget: 10, now: "not a date", log })).toThrow();
  });

  it("an empty candidate list packs to an empty, valid context", () => {
    const log = createMemoryEventLog();
    expect(packContext([], { tokenBudget: 10, now: NOW, log })).toMatchObject({ items: [], dropped: [], tokensUsed: 0 });
  });
});
