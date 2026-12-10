// D3 part 2 (dreaming): a pure, model-free preference profile folded from EXISTING preference fact records.
// Evidence class: deterministic fixtures (hand-built records carrying the metadata the fact extractor writes). The module is
// imported per test so a missing module fails by test name.
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";

interface Over { kind?: "semantic" | "preference"; subject?: string; subjectId?: string; timestamp?: string; session?: string; turn?: number;
  negated?: boolean; event?: boolean; status?: string; spans?: ReadonlyArray<readonly [string, number, number]> }

function pref(id: string, attr: string, object: string, over: Over = {}): MemoryRecord {
  const subject = over.subject ?? "Alice";
  const spans = over.spans ?? [[`u-${id}`, 4, 22]];
  return {
    id, scope: "user", ownerId: "u", kind: over.kind ?? "preference", content: `${subject} prefers ${object}`, tags: [], importance: 1,
    createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z",
    metadata: {
      source: { conversationId: "c", sessionId: over.session ?? `s-${id}`, ...(over.turn === undefined ? {} : { turnIndex: over.turn }),
        ...(over.timestamp === undefined ? {} : { timestamp: over.timestamp }) },
      fact: { version: "conversation-fact/v1", subject, ...(over.subjectId === undefined ? {} : { subjectId: over.subjectId }), relation: `state:${attr}`,
        object, event: over.event ?? false, negated: over.negated ?? false, assertionStatus: over.status ?? "asserted",
        sourceSpans: spans.map(([recordId, start, end]) => ({ recordId, turnId: "t", start, end, quote: "q" })) }
    }
  } as unknown as MemoryRecord;
}

describe("buildPreferenceProfile (D3 part 2)", () => {
  it("three sessions of preferences fold into one cited profile", async () => {
    const { buildPreferenceProfile } = await import("./preference-profile.js");
    const profile = buildPreferenceProfile([
      pref("p1", "cuisine", "italian", { timestamp: "2026-01-01T00:00:00.000Z" }),
      pref("p3", "drink", "tea", { timestamp: "2026-02-01T00:00:00.000Z" }),
      pref("p2", "cuisine", "thai", { timestamp: "2026-03-01T00:00:00.000Z" })
    ])!;
    expect(profile.lines).toHaveLength(1);
    expect(profile.lines[0]).toBe("Alice preferences: cuisine: thai (from 2026-03-01, [mem:p2], spans u-p2@4-22); drink: tea (from 2026-02-01, [mem:p3], spans u-p3@4-22)");
    expect(profile.text).toContain(profile.lines[0]!);
  });

  it("unordered values are listed, not picked", async () => {
    const { buildPreferenceProfile } = await import("./preference-profile.js");
    const [line] = buildPreferenceProfile([
      pref("a", "drink", "tea", { timestamp: "2026-04-01T00:00:00.000Z" }),
      pref("b", "drink", "coffee", { timestamp: "2026-04-01T00:00:00.000Z" })
    ])!.lines;
    expect(line).toBe("Alice preferences: drink: values seen: tea ([mem:a], spans u-a@4-22), coffee ([mem:b], spans u-b@4-22)");
  });

  it("negated, event and non-preference facts add nothing", async () => {
    const { buildPreferenceProfile } = await import("./preference-profile.js");
    expect(buildPreferenceProfile([
      pref("n", "drink", "tea", { negated: true }),
      pref("e", "drink", "tea", { event: true }),
      pref("s", "drink", "tea", { kind: "semantic" }),
      pref("u", "drink", "tea", { status: "uncertain" })
    ])).toBeUndefined();
  });

  it("a later negation of the current value withdraws it, so no stale value is shown", async () => {
    const { buildPreferenceProfile } = await import("./preference-profile.js");
    const records = [pref("t1", "drink", "tea", { timestamp: "2024-01-01T00:00:00.000Z" }), pref("t2", "drink", "tea", { timestamp: "2024-06-01T00:00:00.000Z", negated: true }),
      pref("c1", "cuisine", "thai", { timestamp: "2024-02-01T00:00:00.000Z" })];
    expect(buildPreferenceProfile(records)!.lines).toEqual(["Alice preferences: cuisine: thai (from 2024-02-01, [mem:c1], spans u-c1@4-22)"]);
    expect(buildPreferenceProfile(records.slice(0, 2))).toBeUndefined();
  });
});
