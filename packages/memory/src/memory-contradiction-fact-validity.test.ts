// D3 part 2: BuildContradictionQueueOptions.factValidity. Evidence class: deterministic fixtures built with the real
// fact-validity builder; no model call, no store.
import { describe, expect, it, vi } from "vitest";
import { buildConversationFactValidity, conversationFactValidityJson, CONVERSATION_FACT_VERSION } from "./extract/conversation-facts.js";
import { buildMemoryContradictionQueue, type BuildContradictionQueueOptions } from "./memory-contradiction-review.js";
import type { MemoryRecord } from "./types.js";

function stated(id: string, object: string, timestamp: string, over: { turn?: number; close?: string; session?: string } = {}): MemoryRecord {
  const source = { conversationId: "c", sessionId: over.session ?? `s-${id}`, ...(over.turn === undefined ? {} : { turnIndex: over.turn }), timestamp };
  const subjectId = JSON.stringify(["c", "participant", "alice"]);
  const fact: Record<string, unknown> = { version: CONVERSATION_FACT_VERSION, subjectId, subject: "Alice", relation: "state:drink", object,
    event: false, negated: false, assertionStatus: "asserted", participants: [{ id: "alice", name: "Alice" }] };
  const validity = conversationFactValidityJson({ ...buildConversationFactValidity("preference", fact, source)!,
    ...(over.close === undefined ? {} : { validTo: over.close, supersededBy: "later", closureReason: "update" as const }) });
  return { id, scope: "user", kind: "preference", content: `Alice drinks only ${object} these days`, tags: [], importance: 1,
    createdAt: timestamp, updatedAt: timestamp, metadata: { source, fact: { ...fact, validity } } } as unknown as MemoryRecord;
}
const on = { factValidity: true } as BuildContradictionQueueOptions;

describe("factValidity contradiction proposals (D3 part 2)", () => {
  it("unordered conflicting values give exactly one idempotent fact-validity brief", () => {
    const records = [stated("a", "tea", "2026-04-01T00:00:00.000Z"), stated("b", "coffee", "2026-04-01T00:00:00.000Z")];
    const first = buildMemoryContradictionQueue(records, on), again = buildMemoryContradictionQueue([...records].reverse(), on);
    expect(first).toHaveLength(1);
    expect(first[0]!.basis).toBe("fact-validity");
    expect(first[0]!.machineCanDecide).toBe(false);
    expect(again.map((b) => b.id)).toEqual(first.map((b) => b.id));
    expect(first[0]!.question).toContain("Alice drinks only");
  });

  it("ordered or closed values give no fact-validity brief", () => {
    const basisOf = (records: MemoryRecord[]) => buildMemoryContradictionQueue(records, on).map((b) => b.basis);
    expect(basisOf([stated("a", "tea", "2026-04-01T00:00:00.000Z"), stated("b", "coffee", "2026-05-01T00:00:00.000Z")])).not.toContain("fact-validity");
    expect(basisOf([stated("a", "tea", "2026-04-01T00:00:00.000Z", { turn: 1 }), stated("b", "coffee", "2026-04-01T00:00:00.000Z", { turn: 2 })])).not.toContain("fact-validity");
    expect(basisOf([stated("a", "tea", "2026-04-01T00:00:00.000Z", { close: "2026-04-02T00:00:00.000Z" }), stated("b", "coffee", "2026-04-01T00:00:00.000Z")])).not.toContain("fact-validity");
  });

  it("factValidity OFF golden: absent, false, a string, inherited or an accessor equal the default queue", () => {
    const records = [stated("a", "tea", "2026-04-01T00:00:00.000Z"), stated("b", "coffee", "2026-04-01T00:00:00.000Z")];
    const base = buildMemoryContradictionQueue(records);
    const getter = vi.fn(() => { throw new Error("factValidity getter ran"); });
    const variants: BuildContradictionQueueOptions[] = [{ factValidity: false } as BuildContradictionQueueOptions,
      { factValidity: "true" } as unknown as BuildContradictionQueueOptions, Object.create({ factValidity: true }) as BuildContradictionQueueOptions,
      Object.defineProperty({}, "factValidity", { enumerable: true, get: getter }) as BuildContradictionQueueOptions];
    for (const options of variants) expect(buildMemoryContradictionQueue(records, options)).toEqual(base);
    expect(getter).not.toHaveBeenCalled();
    expect(base.map((b) => b.basis)).not.toContain("fact-validity");
  });
});
