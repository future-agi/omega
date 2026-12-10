import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import {
  DEFAULT_MEMORY_ANSWER_TIME_SELECTION, selectMemoryCandidates,
  type MemorySelectionEvidence, type MemorySelectionRequest, type MemorySelector
} from "./memory-selection.js";
import { memoryAnswerTimeSelectionEnabled, setDefaultMemorySelectorSource } from "./memory-selection-default.js";
import type { MemoryQuery } from "./types.js";

const directories: string[] = [];
const QUERY = { scopes: ["workspace" as const], workspaceId: "contract", text: "ledger", limit: 1,
  now: "2026-11-06T00:00:00.000Z" };
type Store = InMemoryMemoryStore | FileMemoryStore;

async function makeStore(kind: "memory" | "file", selector?: MemorySelector, lexical = false): Promise<Store> {
  const options = { embedder: null, lexical, ...(selector === undefined ? {} : { selector }) };
  if (kind === "memory") return new InMemoryMemoryStore(options);
  const directory = await mkdtemp(join(tmpdir(), "memory-core-contract-"));
  directories.push(directory);
  return new FileMemoryStore(join(directory, "memory.json"), options);
}

async function seed(store: Store): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await store.put({ scope: "workspace", workspaceId: "contract", content: `ledger note ${index}`,
      tags: [], importance: 0.5 });
  }
}

afterEach(async () => {
  setDefaultMemorySelectorSource(undefined);
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

it("keeps selection off unless a caller opts in and a selector is available", () => {
  const selector: MemorySelector = { async select() { return { text: "[m2]" }; } };
  expect(DEFAULT_MEMORY_ANSWER_TIME_SELECTION).toBe(false);
  expect(memoryAnswerTimeSelectionEnabled(selector)).toBe(false);
  expect(memoryAnswerTimeSelectionEnabled(selector, false)).toBe(false);
  expect(memoryAnswerTimeSelectionEnabled(selector, true)).toBe(true);
  expect(memoryAnswerTimeSelectionEnabled(undefined, true)).toBe(false);
});

describe.each(["memory", "file"] as const)("%s explicit selection contract", (kind) => {
  it.each(["store", "installed"] as const)("a %s selector alone buys no call; explicit singleton selection chooses the tail", async (source) => {
    const seen: MemorySelectionRequest[] = [];
    const selector: MemorySelector = { id: "tail", async select(request) {
      seen.push(request);
      return { text: request.candidates.slice(-3).reverse().map((candidate) => `[${candidate.id}]`).join(" ") };
    } };
    if (source === "installed") setDefaultMemorySelectorSource(() => selector);
    const store = await makeStore(kind, source === "store" ? selector : undefined);
    await seed(store);
    const ranked = await store.search({ ...QUERY, limit: 8, retrieval: { answerTimeSelection: false } });
    expect(ranked).toHaveLength(8);
    const off = await store.search({ ...QUERY, retrieval: { answerTimeSelection: false } });
    const policies: (MemoryQuery["retrieval"])[] = [undefined, { selectionPool: 8 }, { answerTimeSelection: false }];
    for (const retrieval of policies) {
      const result = await store.search({ ...QUERY, ...(retrieval === undefined ? {} : { retrieval }) });
      expect(result).toEqual(off);
      expect(result.every((row) => row.selection === undefined)).toBe(true);
      expect(seen).toHaveLength(0);
    }
    const single = await store.search({ ...QUERY, retrieval: { answerTimeSelection: true, selectionPool: 8 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.candidates).toHaveLength(8);
    expect(seen[0]?.limit).toBe(1);
    expect(single.map((row) => row.record.id)).toEqual([ranked[7]!.record.id]);
    expect(single[0]?.selection).toMatchObject({ fallback: "none", named: 3, padded: 0, pool: 8, retrievedRank: 7 });
    const pair = await store.search({ ...QUERY, limit: 2, retrieval: { answerTimeSelection: true, selectionPool: 8 } });
    expect(seen).toHaveLength(2);
    expect(pair.map((row) => row.record.id)).toEqual([ranked[7]!.record.id, ranked[0]!.record.id]);
    expect(pair[0]?.selection).toMatchObject({ fallback: "padded", named: 3, padded: 1, pool: 8 });
  });

  it.each(["deleted-name", "live-tail", "fallback"] as const)("preserves the singleton lexical deletion fence for %s", async (reply) => {
    let store: Store;
    let calls = 0;
    let victim = "";
    const selector: MemorySelector = { async select(request) {
      calls += 1;
      victim = request.candidates[0]!.ref!;
      expect(await store.delete(victim)).toBe(true);
      return reply === "fallback" ? { text: "", error: "provider_error" }
        : { text: `[${request.candidates[reply === "deleted-name" ? 0 : 7]!.id}]` };
    } };
    store = await makeStore(kind, selector, true);
    await seed(store);
    const ranked = await store.search({ ...QUERY, limit: 8, retrieval: { answerTimeSelection: false } });
    expect(ranked).toHaveLength(8);
    const result = await store.search({ ...QUERY, retrieval: { answerTimeSelection: true, selectionPool: 8 } });
    expect(calls).toBe(1);
    expect(victim).toBe(ranked[0]!.record.id);
    expect((await store.list("workspace")).some((row) => row.id === victim)).toBe(false);
    if (reply === "deleted-name") {
      expect(result).toEqual([]);
    } else {
      expect(result.map((row) => row.record.id)).toEqual([ranked[reply === "live-tail" ? 7 : 1]!.record.id]);
      expect(result[0]?.selection).toMatchObject({ removed: 1, fallback: reply === "live-tail" ? "none" : "full" });
      if (reply === "fallback") expect(result[0]?.selection?.error).toBe("provider_error");
      else expect(result[0]?.selection?.error).toBeUndefined();
    }
  });
});

interface Row { readonly id: string; readonly selection?: MemorySelectionEvidence }
const rows = Array.from({ length: 6 }, (_, index) => ({ id: `m${index + 1}`,
  candidate: { id: `m${index + 1}`, content: `ledger ${index}` }, row: { id: `m${index + 1}` } as Row }));
const attach = (row: Row, selection: MemorySelectionEvidence): Row => ({ ...row, selection });

describe("product seam head floor", () => {
  it.each([
    { limit: 1, dropHead: false, expected: ["m6"], padded: 0 },
    { limit: 1, dropHead: true, expected: ["m6"], padded: 0 },
    { limit: 2, dropHead: false, expected: ["m6", "m1"], padded: 1 },
    { limit: 2, dropHead: true, expected: ["m6", "m2"], padded: 1 },
    { limit: 3, dropHead: false, expected: ["m6", "m5", "m1"], padded: 1 },
    { limit: 3, dropHead: true, expected: ["m6", "m5", "m2"], padded: 1 }
  ])("limit $limit, removed head $dropHead keeps the named slot and the applicable floor", async ({ limit, dropHead, expected, padded }) => {
    let calls = 0;
    const selector: MemorySelector = { async select() { calls += 1; return { text: "[m6] [m5] [m4]" }; } };
    const result = await selectMemoryCandidates(selector, { query: "ledger", limit }, rows, attach,
      { live: (row) => !dropHead || row.id !== "m1" });
    expect(calls).toBe(1);
    expect(result.map((row) => row.id)).toEqual(expected);
    expect(result[0]?.selection).toMatchObject({ fallback: padded === 0 ? "none" : "padded", named: 3, padded, pool: 6, retrievedRank: 5 });
    expect(result[0]?.selection?.removed).toBe(dropHead ? 1 : undefined);
  });

  it.each([false, true])("an invalid or failed singleton reply still falls back to the live head (failed: %s)", async (failed) => {
    const selector: MemorySelector = { async select() {
      return failed ? { text: "[m6]", error: "provider_error" } : { text: "no matching label" };
    } };
    const result = await selectMemoryCandidates(selector, { query: "ledger", limit: 1 }, rows, attach,
      { live: (row) => row.id !== "m1" });
    expect(result.map((row) => row.id)).toEqual(["m2"]);
    expect(result[0]?.selection).toMatchObject({ fallback: "full", named: 0, padded: 1, removed: 1, retrievedRank: 1 });
    expect(result[0]?.selection?.error).toBe(failed ? "provider_error" : undefined);
  });
});
