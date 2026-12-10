/** A file-store consolidation batch screens the records it inserts, as the single-write path does. Synthetic fixtures only. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore, applyFileMemoryConsolidationBatch,
  type MemoryConsolidationPlan
} from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";
const NOW = "2030-01-01T00:00:00.000Z";
const blocked = { code: "MEMORY_WRITE_BLOCKED" };
let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-screen-fix-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

function record(id: string, content: string): MemoryRecord {
  return { id, scope: "workspace", workspaceId: "acme", kind: "working", content, importance: 0.3, tags: [], createdAt: NOW, updatedAt: NOW };
}
function addPlan(added: MemoryRecord): MemoryConsolidationPlan {
  return {
    id: "plan-add", fingerprint: "fp", generatedAt: NOW, sourceBundleId: "bundle", sourceSnapshotId: "snapshot", status: "ready",
    summary: {}, gates: [], rollback: {},
    actions: [{
      id: "add", kind: "write_memory_record", phase: "mutate", priority: "high", label: "Insert", detail: "",
      dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
      proposedMutation: { kind: "add_record", record: added, preserveProvenance: true }
    }]
  };
}
const addStep = (added: MemoryRecord) => ({ actionId: "add", kind: "add_record" as const, record: added });

describe("file-store consolidation batch screens the records it inserts", () => {
  it("refuses an add_record that holds a secret, and the file keeps what it held", async () => {
    const file = path.join(tmp, "memory.json");
    const store = new FileMemoryStore(file, { encryption: false });
    const kept = await store.put({ content: "kept record", scope: "workspace", workspaceId: "acme", tags: [], importance: 0.1 });
    const before = await readFile(file, "utf8");
    const added = record("mem_batch_secret", `deploy with ${SECRET}`);
    await expect(applyFileMemoryConsolidationBatch(store, addPlan(added), [addStep(added)])).rejects.toMatchObject(blocked);
    expect((await store.list()).map((r) => r.id)).toEqual([kept.id]);
    expect(await readFile(file, "utf8")).toBe(before);
  });
  it("still inserts a clean add_record", async () => {
    const store = new FileMemoryStore(path.join(tmp, "memory.json"), { encryption: false });
    const added = record("mem_batch_clean", "a clean replay summary");
    const result = await applyFileMemoryConsolidationBatch(store, addPlan(added), [addStep(added)]);
    expect(result.addedRecordIds).toEqual(["mem_batch_clean"]);
  });
  it("a store built with writeGate: false inserts it as given", async () => {
    const store = new FileMemoryStore(path.join(tmp, "memory.json"), { encryption: false, writeGate: false });
    const added = record("mem_batch_open", `deploy with ${SECRET}`);
    await applyFileMemoryConsolidationBatch(store, addPlan(added), [addStep(added)]);
    expect((await store.list())[0]?.content).toContain(SECRET);
  });
});

