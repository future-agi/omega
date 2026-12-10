import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";

const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", now: "2026-11-06T00:00:00.000Z", limit: 3,
  retrieval: { answerTimeSelection: true, selectionPool: 10 } };

describe.each(["memory", "file"] as const)("%s store live selection check", (backend) => {
  it.each(["keep", "named", "head", "all"] as const)("checks current presence after the selector: %s", async (mode) => {
    const directory = backend === "file" ? await mkdtemp(join(tmpdir(), "memory-selection-live-")) : undefined;
    try {
      let store: InMemoryMemoryStore | FileMemoryStore;
      let seen: MemorySelectionRequest | undefined;
      const removed: string[] = [];
      const selector: MemorySelector = { async select(request) {
        seen = request;
        const victims = mode === "all" ? request.candidates : mode === "head" ? request.candidates.slice(0, 1)
          : mode === "named" ? request.candidates.slice(4, 5) : [];
        for (const candidate of victims) {
          expect(candidate.ref).toBeDefined();
          removed.push(candidate.ref!);
          await store.delete(candidate.ref!);
        }
        return { text: mode === "all" ? request.candidates.map((candidate) => `[${candidate.id}]`).join(" ") : "[m5] [m6] [m7]" };
      } };
      store = directory === undefined ? new InMemoryMemoryStore({ selector }) : new FileMemoryStore(join(directory, "memory.json"), { selector });
      for (let index = 0; index < 10; index += 1) {
        await store.put({ scope: "workspace", workspaceId: "w", content: `ledger note ${index}`, tags: [], importance: 0.5 });
      }
      const before = await store.search({ ...QUERY, limit: 10, retrieval: { answerTimeSelection: false } });
      expect(before).toHaveLength(10);
      const result = await store.search(QUERY);
      expect(seen?.candidates).toHaveLength(10);
      if (mode === "all") {
        expect(removed).toHaveLength(10);
        expect(result).toEqual([]);
      } else {
        expect(result).toHaveLength(3);
        expect(result.every((row) => !removed.includes(row.record.id))).toBe(true);
        const liveHead = seen!.candidates[mode === "head" ? 1 : 0]!.ref;
        expect(result.some((row) => row.record.id === liveHead)).toBe(true);
        if (mode === "keep") {
          expect(removed).toEqual([]);
          expect(result.some((row) => row.record.id === seen!.candidates[4]!.ref)).toBe(true);
        } else {
          expect(removed).toHaveLength(1);
          expect(result.every((row) => row.selection?.removed === 1)).toBe(true);
        }
      }
      const present = new Set((await store.list("workspace")).map((record) => record.id));
      expect(result.every((row) => present.has(row.record.id))).toBe(true);
      expect(removed.every((id) => !present.has(id))).toBe(true);
    } finally {
      if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    }
  });
});
