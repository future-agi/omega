import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createBitemporalEnvelope } from "./envelope.js";
import { openTemporalContradictionDecision, resolveTemporalContradictionDecision } from "./decision.js";
import { FileTemporalDecisionStore, InMemoryTemporalDecisionStore } from "./decision-store.js";

function decision(id = "conflict-1", scopeKey = "workspace:acme") {
  const envelope = createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", coverage: "asserted" });
  return openTemporalContradictionDecision({
    id, scopeKey, openedAt: "2026-02-01T00:00:00.000Z", basis: "explicit", subjectKey: "refunds",
    held: { id: "held", authority: "human", envelope }, incoming: { id: "incoming", authority: "unverified", envelope },
    heldSummary: "held policy", incomingSummary: "new claim"
  });
}
const resolution = { at: "2026-02-02T00:00:00.000Z", by: "reviewer", verdict: "keep-held" as const, rationale: "checked policy" };

describe("temporal decision persistence", () => {
  it("keeps authored open and resolved decisions across a restart and filters the operator queue", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-temporal-decisions-"));
    try {
      const file = path.join(dir, "decisions.json");
      const first = new FileTemporalDecisionStore(file);
      expect(await first.list()).toEqual([]);
      const opened = decision();
      await first.put(opened);
      const restarted = new FileTemporalDecisionStore(file);
      expect(await restarted.get(opened.id)).toEqual(opened);
      const closed = resolveTemporalContradictionDecision(opened, resolution, { authenticatedCaller: resolution.by });
      await restarted.put(closed);
      await first.put(decision("conflict-2", "workspace:other"));
      const fresh = new FileTemporalDecisionStore(file);
      expect(await fresh.get(opened.id)).toEqual(closed);
      expect(await fresh.list({ status: "open", scopeKey: "workspace:acme" })).toEqual([]);
      expect(await fresh.list({ status: "open" })).toHaveLength(1);
      await expect(fresh.put({ ...closed, resolution: { ...resolution, rationale: "rewritten history" } })).rejects.toThrow(/closed/i);
      await expect(fresh.put({ ...closed, status: "open", resolution: undefined })).rejects.toThrow(/closed/i);
      expect(await new FileTemporalDecisionStore(file).get(opened.id)).toEqual(closed);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("serializes concurrent writers without losing decisions", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-temporal-writers-"));
    try {
      const file = path.join(dir, "decisions.json");
      await Promise.all(Array.from({ length: 8 }, (_, index) => new FileTemporalDecisionStore(file).put(decision(`conflict-${index}`))));
      expect(await new FileTemporalDecisionStore(file).list()).toHaveLength(8);
      await writeFile(file, JSON.stringify({ protocol: "unknown", decisions: [] }));
      await expect(new FileTemporalDecisionStore(file).list()).rejects.toThrow(/protocol/i);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("refuses unauthored resolutions, changed evidence, and system resolution of operator decisions", async () => {
    const store = new InMemoryTemporalDecisionStore();
    const opened = decision();
    await store.put(opened);
    await expect(store.put({ ...opened, heldFactId: "substituted" })).rejects.toThrow(/evidence/i);
    await expect(store.put({ ...opened, status: "resolved" })).rejects.toThrow(/resolution/i);
    await expect(store.put({ ...opened, status: "resolved", resolution: { ...resolution, by: "system" } })).rejects.toThrow(/operator/i);
    await expect(store.put({ ...opened, status: "resolved", resolution: { ...resolution, rationale: "" } })).rejects.toThrow(/rationale/i);
    expect(await store.get(opened.id)).toEqual(opened);
  });
});
