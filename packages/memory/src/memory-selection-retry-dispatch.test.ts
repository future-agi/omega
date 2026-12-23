import { readFileSync, readlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createModelMemorySelector, type MemorySelectionModelRequest } from "./memory-selection-model.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", tags: ["visible"],
  now: "2026-11-06T00:00:00.000Z", limit: 3, retrieval: { answerTimeSelection: true } };
type Store = FileMemoryStore | InMemoryMemoryStore;
async function seed(store: Store): Promise<MemoryRecord[]> {
  const records: MemoryRecord[] = [];
  for (let i = 0; i < 8; i += 1) records.push(await store.put({ scope: "workspace", workspaceId: "w",
    content: `ledger canary ${i}`, tags: ["visible"], importance: 0.5 }));
  return records;
}

afterEach(() => vi.restoreAllMocks());

describe.each(["memory", "file"] as const)("%s same-request retry authorization", (backend) => {
  it.each(["keep", "delete", "replace", "revoke"] as const)("rechecks original candidates after %s without redispatching stale data", async (mode) => {
    const directory = backend === "file" ? await mkdtemp(join(tmpdir(), "selection-retry-")) : undefined;
    const file = directory === undefined ? undefined : join(directory, "memory.json");
    const seen: MemorySelectionModelRequest[] = [];
    const leaseOwners: string[] = [];
    const events: unknown[] = [];
    let reader: Store;
    let writer: Store;
    let victim: MemoryRecord;
    let mutationComplete = false;
    const options = { provider: { async generate(input: MemorySelectionModelRequest) {
      seen.push(input);
      if (file !== undefined) leaseOwners.push(process.platform === "win32" ? readFileSync(`${file}.selection-dispatch.lock`, "utf8") : readlinkSync(`${file}.selection-dispatch.lock`));
      if (seen.length === 1) {
        if (mode === "delete" || mode === "replace") expect(await writer.delete(victim.id)).toBe(true);
        if (mode === "replace") await writer.applyConsolidationWrite({ ...victim, content: "ledger replacement" });
        if (mode === "revoke") await writer.applyConsolidationWrite({ ...victim, tags: ["hidden"] });
        mutationComplete = mode !== "keep";
        return { content: "[m8] [m1", raw: { finish_reason: "length" } };
      }
      // The retry lease must be released at invocation, not at response completion. Waiting on this
      // deletion would deadlock if the retry held the dispatch lease across the provider await.
      expect(mode).toBe("keep");
      expect(await writer.delete(victim.id)).toBe(true);
      mutationComplete = true;
      return { content: "[m8] [m1] [m7]" };
    } }, onEvent: (event: unknown) => events.push(event) };
    try {
      const selector = createModelMemorySelector(options);
      reader = file === undefined ? new InMemoryMemoryStore({ selector, embedder: null }) : new FileMemoryStore(file, { selector, embedder: null });
      const records = await seed(reader);
      victim = records[0]!;
      writer = file === undefined ? reader : new FileMemoryStore(file, { selector: null, embedder: null });
      const unselected = await reader.search({ ...QUERY, limit: 100, retrieval: { answerTimeSelection: false } });
      const result = await reader.search(QUERY);
      expect(mutationComplete).toBe(true);
      expect(seen).toHaveLength(mode === "keep" ? 2 : 1);
      if (file !== undefined) {
        expect(leaseOwners).toHaveLength(seen.length);
        expect(leaseOwners.every((owner) => owner.startsWith("omega-memory-dispatch-v1-"))).toBe(true);
        if (mode === "keep") expect(leaseOwners[1]).not.toBe(leaseOwners[0]);
      }
      expect(result).toHaveLength(3);
      expect(result.some((row) => row.record.id === victim.id)).toBe(false);
      expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
      if (mode === "keep") {
        expect(seen[1]).toBe(seen[0]);
        expect(events).toEqual([]);
        expect(result.every((row) => row.selection?.error === undefined)).toBe(true);
      } else {
        // A replacement was not part of the admitted snapshot, so compare the surviving old cut.
        expect(result.map((row) => row.record.id)).toEqual(unselected.filter((row) => row.record.id !== victim.id).slice(0, 3).map((row) => row.record.id));
        expect(result[0]?.selection).toMatchObject({ fallback: "full", named: 0, error: "selection_stale" });
        expect(events).toEqual([{ type: "memory.selection.fallback", reason: "selection_stale", attempts: 1 }]);
      }
    } finally {
      if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    }
  });
});

it("invokes the retry provider in the same turn as the final memory live check", async () => {
  let store: InMemoryMemoryStore;
  let victim: MemoryRecord;
  let calls = 0;
  let mutated = false;
  let queued = false;
  let mutation = Promise.resolve();
  let retryAfterMutation: boolean | undefined;
  const selector = createModelMemorySelector({ provider: { async generate() {
    calls += 1;
    if (calls === 1) return { content: "" };
    retryAfterMutation = mutated;
    await mutation;
    return { content: "[m8] [m1] [m7]" };
  } } });
  store = new InMemoryMemoryStore({ selector, embedder: null });
  victim = (await seed(store))[0]!;
  const records = (store as unknown as { records: Map<string, MemoryRecord> }).records;
  const get = records.get.bind(records);
  let retryReads = 0;
  vi.spyOn(records, "get").mockImplementation((id) => {
    const record = get(id);
    if (calls === 1 && id === victim.id && ++retryReads === 2 && !queued) {
      queued = true;
      queueMicrotask(() => {
        mutation = store.delete(victim.id).then((deleted) => { mutated = deleted; });
      });
    }
    return record;
  });
  await store.search(QUERY);
  await mutation;
  expect(queued).toBe(true);
  expect(mutated).toBe(true);
  expect(calls).toBe(2);
  expect(retryAfterMutation).toBe(false);
});
