import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryMemoryStore } from "../stores/memory.js";
import { MemoryWriteBlockedError } from "../stores/memory-store-write-gate.js";
import { EVAL_INGEST_IMPORTANCE, ingestCorpus, type IngestOptions } from "./ingest.js";
import type { MemoryEvalCorpusItem } from "./types.js";

// Deliberately fake, single-character body: the default secret.github-token rule checks shape,
// not entropy. Keep the prefix and construction explicit; this is not a generated credential.
const GATE_FIXTURE: Readonly<{ text: string; detector: string }> = {
  text: "ghp_" + "a".repeat(36),
  detector: "secret.github-token"
};
const OPTIONS = {
  scope: "workspace",
  workspaceId: "ingest-gate-test",
  runId: "ingest-gate-test"
} as const satisfies IngestOptions;
const BEFORE: MemoryEvalCorpusItem = {
  id: "benign-before",
  sessionId: "session-a",
  text: "The cobalt bicycle is parked beside the library."
};
const REFUSED: MemoryEvalCorpusItem = {
  id: "refused-middle",
  sessionId: "session-a",
  text: GATE_FIXTURE.text
};
const AFTER: MemoryEvalCorpusItem = {
  id: "benign-after",
  sessionId: "session-a",
  text: "The marigold flowers grow beside the greenhouse."
};

function memoryStore(): InMemoryMemoryStore {
  // Disable optional process-wide model defaults, NOT the write gate: these are offline tests
  // against the real default refusal policy, even when another test installs an embedder.
  return new InMemoryMemoryStore({ embedder: null, selector: null });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ingestCorpus reports product write-gate refusals per item", () => {
  it("the real default gate refuses the fake fixture without echoing its content", async () => {
    const store = memoryStore();
    const failure: unknown = await store.put({
      scope: OPTIONS.scope,
      workspaceId: OPTIONS.workspaceId,
      content: GATE_FIXTURE.text,
      tags: [],
      importance: EVAL_INGEST_IMPORTANCE
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(MemoryWriteBlockedError);
    if (!(failure instanceof MemoryWriteBlockedError)) {
      throw new Error("Expected the default gate to refuse the synthetic fixture");
    }
    expect(failure.code).toBe("MEMORY_WRITE_BLOCKED");
    expect(failure.blockedBy).toEqual([GATE_FIXTURE.detector]);
    expect(failure.message).not.toContain(GATE_FIXTURE.text);
    expect(failure.message).not.toContain("a".repeat(36));
    expect(await store.list(OPTIONS.scope)).toEqual([]);
  });

  it("continues past a refusal and returns only its id and code", async () => {
    const store = memoryStore();
    // RED on the pinned start bytes: the middle put rejects this await, so AFTER is never written.
    const result = await ingestCorpus(store, [BEFORE, REFUSED, AFTER], OPTIONS);

    expect(result).toEqual({
      written: 2,
      lost: [],
      elapsedMs: expect.any(Number),
      refused: [{ id: REFUSED.id, code: "MEMORY_WRITE_BLOCKED" }]
    });
    const records = await store.list(OPTIONS.scope);
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.metadata?.evalItemId).sort()).toEqual(
      [BEFORE.id, AFTER.id].sort()
    );
    expect(records.map((record) => record.content).sort()).toEqual([BEFORE.text, AFTER.text].sort());
    const serialized = JSON.stringify({ result, records });
    expect(serialized).not.toContain(GATE_FIXTURE.text);
    expect(serialized).not.toContain("a".repeat(36));
    expect(serialized).not.toContain(GATE_FIXTURE.detector);

    for (const item of [BEFORE, AFTER]) {
      const hits = await store.search({
        text: item.text,
        scopes: [OPTIONS.scope],
        workspaceId: OPTIONS.workspaceId,
        limit: 10
      });
      expect(hits.map((hit) => hit.record.metadata?.evalItemId)).toContain(item.id);
      expect(hits.some((hit) => hit.record.metadata?.evalItemId === REFUSED.id)).toBe(false);
      expect(JSON.stringify(hits)).not.toContain(GATE_FIXTURE.text);
    }
  });

  it("preserves written, lost and metadata-only bookkeeping when nothing is refused", async () => {
    const store = memoryStore();
    const result = await ingestCorpus(store, [BEFORE, AFTER], OPTIONS);
    expect(result).toEqual({ written: 2, lost: [], elapsedMs: expect.any(Number), refused: [] });
    const records = await store.list(OPTIONS.scope);
    expect(records).toHaveLength(2);
    for (const item of [BEFORE, AFTER]) {
      expect(records.find((record) => record.metadata?.evalItemId === item.id)).toMatchObject({
        content: item.text,
        scope: OPTIONS.scope,
        workspaceId: OPTIONS.workspaceId,
        tags: [],
        importance: EVAL_INGEST_IMPORTANCE,
        metadata: {
          evalItemId: item.id,
          evalSessionId: item.sessionId,
          evalRunId: OPTIONS.runId
        }
      });
    }
  });

  it("returns an empty refusal array for an empty corpus without attempting a write", async () => {
    const store = memoryStore();
    const put = vi.spyOn(store, "put");
    expect(await ingestCorpus(store, [], OPTIONS)).toEqual({
      written: 0, lost: [], elapsedMs: expect.any(Number), refused: []
    });
    expect(put).not.toHaveBeenCalled();
  });

  it("reports every refusal in corpus order even when no item is accepted", async () => {
    const store = memoryStore();
    const second = { ...REFUSED, id: "refused-last" };
    expect(await ingestCorpus(store, [REFUSED, second], OPTIONS)).toEqual({
      written: 0,
      lost: [],
      elapsedMs: expect.any(Number),
      refused: [
        { id: REFUSED.id, code: "MEMORY_WRITE_BLOCKED" },
        { id: second.id, code: "MEMORY_WRITE_BLOCKED" }
      ]
    });
    expect(await store.list(OPTIONS.scope)).toEqual([]);
  });

  it("keeps an accepted-then-erased write in lost but never treats a refusal as a loss", async () => {
    const store = memoryStore();
    const put = store.put.bind(store);
    vi.spyOn(store, "put").mockImplementation(async (record) => {
      const saved = await put(record);
      if (record.metadata?.evalItemId === BEFORE.id) {
        await store.delete(saved.id);
      }
      return saved;
    });

    expect(await ingestCorpus(store, [BEFORE, REFUSED, AFTER], OPTIONS)).toEqual({
      written: 2,
      lost: [BEFORE.id],
      elapsedMs: expect.any(Number),
      refused: [{ id: REFUSED.id, code: "MEMORY_WRITE_BLOCKED" }]
    });
    expect((await store.list(OPTIONS.scope)).map((record) => record.metadata?.evalItemId)).toEqual([AFTER.id]);
  });

  it.each([
    { label: "a plain Error", failure: new Error("storage unavailable") },
    {
      label: "an unrelated code despite a gate-like error name",
      failure: Object.assign(new Error("storage unavailable"), { name: "MemoryWriteBlockedError", code: "EIO" })
    },
    { label: "a non-Error thrown value", failure: null }
  ])("propagates $label from put unchanged", async ({ failure }) => {
    const store = memoryStore();
    const put = vi.spyOn(store, "put").mockRejectedValueOnce(failure);
    const list = vi.spyOn(store, "list");
    await expect(ingestCorpus(store, [BEFORE, AFTER], OPTIONS)).rejects.toBe(failure);
    expect(put).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
  });

  it("still propagates an ordinary put error after a genuine refusal", async () => {
    const store = memoryStore();
    const failure = new Error("later write unavailable");
    const put = store.put.bind(store);
    const attempts: string[] = [];
    vi.spyOn(store, "put").mockImplementation(async (record) => {
      const id = record.metadata?.evalItemId;
      if (typeof id === "string") attempts.push(id);
      if (id === AFTER.id) throw failure;
      return put(record);
    });
    await expect(ingestCorpus(store, [REFUSED, AFTER, BEFORE], OPTIONS)).rejects.toBe(failure);
    expect(attempts).toEqual([REFUSED.id, AFTER.id]);
    expect(await store.list(OPTIONS.scope)).toEqual([]);
  });

  it.each([
    { label: "ordinary", failure: new Error("verification unavailable") },
    { label: "gate-class", failure: new MemoryWriteBlockedError([GATE_FIXTURE.detector]) }
  ])("does not catch a $label error from the verification pass", async ({ failure }) => {
    const store = memoryStore();
    vi.spyOn(store, "list").mockRejectedValueOnce(failure);
    await expect(ingestCorpus(store, [BEFORE], OPTIONS)).rejects.toBe(failure);
  });
});
