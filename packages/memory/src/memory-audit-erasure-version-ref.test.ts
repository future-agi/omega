import { describe, expect, it } from "vitest";
import { memoryOperationHasErasureContent, memoryOperationHasErasureResidual } from "./stores/memory-audit-erasure.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import type { MemoryOperation } from "./stores/memory.js";

// C1: a snapshot version ref names the record by id and carries its tags, fingerprint and metadata but no content. The detector a
// verify uses must report such a ref as residual, or a store that left one behind would certify a clean erase.

const ANA = "mem_ana";
const entry = (records: unknown[]): MemoryOperation => ({
  id: "memop_1", kind: "snapshot.create", createdAt: "2026-11-22T00:00:00.000Z", after: { id: "snap_1", records } as never
}) as MemoryOperation;

describe("memoryOperationHasErasureResidual and snapshot version refs (C1)", () => {
  it("flags an id-bearing ref that still carries tags", () => {
    expect(memoryOperationHasErasureResidual(entry([{ id: ANA, tags: ["ERASURE_CANARY_2"] }]), ANA)).toBe(true);
  });
  it("flags an id-bearing ref that still carries a fingerprint", () => {
    expect(memoryOperationHasErasureResidual(entry([{ id: ANA, fingerprint: "ab12cd34" }]), ANA)).toBe(true);
  });
  it("flags an id-bearing ref that still carries metadata", () => {
    expect(memoryOperationHasErasureResidual(entry([{ id: ANA, metadata: { tags: ["ERASURE_CANARY_2"] } }]), ANA)).toBe(true);
  });
  it("does not flag the redacted form or another record's ref", () => {
    expect(memoryOperationHasErasureResidual(entry([{ id: ANA, redacted: true }, { id: "mem_bo", tags: ["bo"], fingerprint: "ff00ff00" }]), ANA)).toBe(false);
  });
  it("keeps the redaction form content-only, so a ref-only snapshot entry is scrubbed in place and not wiped", async () => {
    expect(memoryOperationHasErasureContent(entry([{ id: ANA, tags: ["ERASURE_CANARY_2"] }]), ANA)).toBe(false);
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: ["botag"], importance: 0.5 });
    const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Ana ERASURE_CANARY_1", tags: ["ERASURE_CANARY_2"], importance: 0.5 });
    await store.snapshot();
    expect((await verifiablyDeleteMemory(store, ana.id)).verified).toBe(true);
    const created = (await store.listOperations()).find((op) => op.kind === "snapshot.create");
    expect(JSON.stringify(created)).not.toContain("ERASURE_CANARY_2");
    expect(JSON.stringify(created)).toContain("botag");
  });
});
