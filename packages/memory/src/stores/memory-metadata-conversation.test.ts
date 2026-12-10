import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import { memoryHeldTenantIdRewrite } from "./memory-held-tenant-ids.js";
import { memoryRecordToJson } from "./memory.js";
import { memoryHeldMetadataIds, memoryMetadataIdLabel, memoryMetadataIds, memoryMetadataIdsChecked } from "./memory-metadata-ids.js";

describe("conversation metadata identifier positions", () => {
  it("checks record references inside span objects, not the span object as an identifier", () => {
    const metadata = { source: { sessionId: "source-session", speaker: "participant" }, fact: {
      sourceRecordIds: ["raw-a", "raw-b"],
      sourceSpans: [{ recordId: "raw-a", start: 0, end: 4, quote: "tea." }, { recordId: "raw-b" }],
      eventTime: { sourceRecordId: "raw-b" }
    } };
    expect(memoryMetadataIds(metadata, "put")).toBe(metadata);
    expect(memoryHeldMetadataIds(metadata)).toEqual([]);
    expect(memoryMetadataIdsChecked(metadata)).toEqual({ kept: metadata });
    expect(memoryMetadataIdLabel("metadata.fact.sourceSpans[1].recordId")).toEqual({ path: ["fact", "sourceSpans", "1", "recordId"] });
    expect(memoryMetadataIdLabel("metadata.fact.sourceRecordIds[1]")).toEqual({ path: ["fact", "sourceRecordIds"], index: 1 });
    for (const label of ["metadata.fact.sourceSpans.recordId", "metadata.fact.sourceSpans[01].recordId", "metadata.fact.sourceSpans[0].quote", "metadata.fact.sourceSpans[-1].recordId"]) {
      expect(memoryMetadataIdLabel(label)).toBeUndefined();
    }
  });

  it("materializes a nested getter once and preserves array shape and unrelated fields", () => {
    let reads = 0;
    const span = Object.defineProperty({ quote: "tea.", start: 0, end: 4 }, "recordId", {
      enumerable: true, get() { reads++; return "raw-a"; }
    });
    const metadata = { fact: { sourceSpans: [span] } };
    const kept = memoryMetadataIds(metadata, "put");
    expect(reads).toBe(1);
    expect(Array.isArray(kept.fact.sourceSpans)).toBe(true);
    expect(JSON.stringify(kept)).toBe('{"fact":{"sourceSpans":[{"quote":"tea.","start":0,"end":4,"recordId":"raw-a"}]}}');
    expect(reads).toBe(1);
    expect(Object.getOwnPropertyDescriptor(span, "recordId")?.get).toBeDefined();
  });

  it("lists and repairs exactly the nested held reference without changing source text or array shape", () => {
    const heldValue = { legacyReference: "raw-a" };
    const record: MemoryRecord = {
      id: "fact-1", scope: "session", sessionId: "s", content: "Ari likes tea.", tags: [], importance: 0.5,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      metadata: { fact: { sourceSpans: [{ recordId: heldValue, start: 0, end: 4, quote: "tea." }, { recordId: "raw-b" }] } }
    };
    const label = "metadata.fact.sourceSpans[0].recordId";
    expect(memoryHeldMetadataIds(record.metadata)).toEqual([{ label, value: heldValue }]);
    expect(memoryMetadataIdsChecked(record.metadata).refused).toEqual({ label, value: heldValue });
    expect(() => memoryMetadataIds(record.metadata, "put")).toThrow(label);
    const repaired = memoryHeldTenantIdRewrite({ get: () => record }, record.id, { [label]: "raw-a" }, { actor: { agentId: "repairer" } }, memoryRecordToJson);
    expect(repaired.record.metadata).toEqual({ fact: { sourceSpans: [{ recordId: "raw-a", start: 0, end: 4, quote: "tea." }, { recordId: "raw-b" }] } });
    expect(repaired.record.content).toBe(record.content);
    expect(repaired.record.sessionId).toBe(record.sessionId);
    expect(memoryHeldMetadataIds(repaired.record.metadata)).toEqual([]);
    expect(memoryHeldMetadataIds(record.metadata)).toEqual([{ label, value: heldValue }]);
  });
});
