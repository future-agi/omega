import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eraseMemoryRecords, FileMemoryStore } from "./stores/memory.js";

/** The record whose log entries are counted, and how often a field reader asked one of them which record it is about. */
const counted = vi.hoisted(() => ({ id: "", reads: 0 }));
vi.mock("./internal/own-fields.js", async (original) => {
  const real = await original<typeof import("./internal/own-fields.js")>();
  return {
    ...real,
    ownField: (value: object, field: string) => {
      const read: unknown = real.ownField(value as Record<string, unknown>, field);
      if (field === "memoryId" && read === counted.id) counted.reads += 1;
      return read;
    },
  };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-one-read-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("a set erase reads an entry of the log as often for a large set as for a small one", async () => {
  const reads: number[] = [];
  for (const count of [10, 80]) {
    const store = new FileMemoryStore(path.join(dir, `${count}.json`), {
      embedder: null,
      selector: null,
    } as never);
    const put = async (ownerId: string, content: string) =>
      (
        await store.put({
          scope: "workspace",
          workspaceId: "w",
          ownerId,
          content,
          tags: [],
          importance: 0.5,
        } as never)
      ).id;
    const kept = await put("bo", "a fact of bo");
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) ids.push(await put("ana", `fact ${index}`));
    Object.assign(counted, { id: kept, reads: 0 });
    expect(await eraseMemoryRecords(store, ids)).toHaveLength(count);
    expect((await store.list()).map(({ id }) => id)).toEqual([kept]);
    reads.push(counted.reads);
  }
  expect(reads[0], "the entry of the kept record is read").toBeGreaterThan(0);
  expect(reads[1]).toBe(reads[0]);
});
