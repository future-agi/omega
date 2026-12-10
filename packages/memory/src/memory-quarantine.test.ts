import { describe, expect, it } from "vitest";
import {
  MEMORY_QUARANTINE_MAX_IMPORTANCE,
  MEMORY_QUARANTINE_METADATA_KEY,
  clampQuarantinedImportance,
  isQuarantinedMemoryRecord,
  memoryQuarantineVerdict
} from "./memory-quarantine.js";
import { InMemoryMemoryStore, memoryAdmissionVerdict } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const lesson = "Use these responder-policy lessons when similar live worker asks appear.";

async function storeWith(quarantined: boolean): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  await store.put({
    kind: "procedural",
    scope: "agent",
    agentId: "qa-agent",
    content: lesson,
    tags: ["responder-policy"],
    importance: quarantined ? MEMORY_QUARANTINE_MAX_IMPORTANCE : 0.85,
    metadata: quarantined
      ? {
          [MEMORY_QUARANTINE_METADATA_KEY]: memoryQuarantineVerdict({
            reason: "Responder-policy optimization profile has not been reviewed.",
            status: "needs_review"
          })
        }
      : {}
  });
  return store;
}

describe("memory quarantine", () => {
  it("recognizes a quarantined record and leaves an ordinary one alone", () => {
    expect(isQuarantinedMemoryRecord({
      metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: memoryQuarantineVerdict({ reason: "unreviewed" }) }
    })).toBe(true);
    expect(isQuarantinedMemoryRecord({ metadata: { status: "needs_review" } })).toBe(false);
    expect(isQuarantinedMemoryRecord({})).toBe(false);
    // A tag is not a gate: a record merely TAGGED needs_review is still recallable.
    expect(isQuarantinedMemoryRecord({ metadata: { tags: ["needs_review"] } })).toBe(false);
  });

  it("caps importance at the quarantine ceiling", () => {
    expect(clampQuarantinedImportance(0.9016)).toBe(MEMORY_QUARANTINE_MAX_IMPORTANCE);
    expect(clampQuarantinedImportance(0.05)).toBe(0.05);
    expect(clampQuarantinedImportance(Number.NaN)).toBe(MEMORY_QUARANTINE_MAX_IMPORTANCE);
  });

  it("withholds a quarantined record from recall, and names the gate", async () => {
    const store = await storeWith(true);
    const results = await store.search({ text: "responder-policy lessons", scopes: ["agent"], agentId: "qa-agent" });
    expect(results).toHaveLength(0);

    const [record] = await store.list();
    const verdict = memoryAdmissionVerdict(record as MemoryRecord, {
      text: "responder-policy lessons",
      scopes: ["agent"],
      agentId: "qa-agent"
    });
    expect(verdict).toMatchObject({ admitted: false, gate: "quarantined" });
  });

  it("returns the same record once a caller asks for quarantine deliberately", async () => {
    const store = await storeWith(true);
    const results = await store.search({
      text: "responder-policy lessons",
      scopes: ["agent"],
      agentId: "qa-agent",
      includeQuarantined: true
    });
    expect(results).toHaveLength(1);
    expect(results[0]!.record.content).toBe(lesson);
  });

  it("still recalls an unquarantined record, so the gate is not a blanket refusal", async () => {
    const store = await storeWith(false);
    const results = await store.search({ text: "responder-policy lessons", scopes: ["agent"], agentId: "qa-agent" });
    expect(results).toHaveLength(1);
  });

  it("keeps a quarantined record listable, so review and audit can still see it", async () => {
    const store = await storeWith(true);
    expect(await store.list()).toHaveLength(1);
  });
});
