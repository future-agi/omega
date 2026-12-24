import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
  type MemoryDeletionReceipt,
} from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const TEXT = "quokka-text";
const OPTIONS = { embedder: null, selector: null } as never;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-set-one-write-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const flushes = () =>
  vi.spyOn(FileMemoryStore.prototype as unknown as { flush: () => Promise<void> }, "flush");
/** The same store twice: `count` records of ana with a text each, two of them alike, one derived from another, links, and a record of bo. */
async function seeded(name: string, count = 6) {
  const file = path.join(dir, name),
    store = new FileMemoryStore(file, OPTIONS),
    ids: string[] = [];
  const put = (content: string, fields = {}) =>
    store.put({
      scope: "workspace",
      workspaceId: "w",
      ownerId: "ana",
      tags: [],
      importance: 0.5,
      content,
      ...fields,
    } as never);
  for (let index = 0; index < count; index += 1)
    ids.push((await put(`${TEXT} ${index < 2 ? "alike" : index}`)).id);
  const bo = await put("a fact of bo", { ownerId: "bo" });
  await store.createLink({
    id: "link_out",
    sourceId: ids[2]!,
    targetId: bo.id,
    kind: "supports",
    metadata: { note: TEXT },
  } as never);
  await store.createLink({
    id: "link_in",
    sourceId: ids[2]!,
    targetId: ids[3]!,
    kind: "supports",
  } as never);
  return { file, store, ids, bo: bo.id };
}
/** Without the ids and times, and with the names of the owner marks: each store has its own key. */
const plain = (receipts: readonly MemoryDeletionReceipt[]) =>
  receipts.map(
    ({
      contentSha256,
      deletedAt: _at,
      recordId: _id,
      cascadedLinkIds,
      ownerMark,
      ...rest
    }) => ({
      ...rest,
      links: cascadedLinkIds.length,
      digest: contentSha256 !== undefined,
      marks: Object.keys(ownerMark ?? {}),
    }),
  );

describe("verifiablyDeleteMemories on a file store", () => {
  it("writes the file once and gives the receipts that erasing one after another gives", async () => {
    const one = await seeded("one.json"),
      all = await seeded("all.json");
    const single: MemoryDeletionReceipt[] = [];
    for (const id of one.ids)
      single.push(await verifiablyDeleteMemory(one.store, id, { reason: "test" }));
    const writes = flushes();
    const receipts = await verifiablyDeleteMemories(all.store, [...all.ids, "mem_absent"], {
      reason: "test",
    });
    expect(
      writes.mock.calls.length,
      "one for the set, the others for the absent id",
    ).toBeLessThanOrEqual(3);
    expect(receipts.map(({ recordId }) => recordId)).toEqual([...all.ids, "mem_absent"]);
    expect(receipts.every(({ verified }) => verified)).toBe(true);
    expect(receipts[0]).toMatchObject({ setErase: true });
    expect(receipts[1]).not.toHaveProperty("setErase");
    expect(receipts[0]?.auditEntriesRedacted).toBe(single[0]?.auditEntriesRedacted);
    // The first of the two alike is verified here, and not when the other one is still there.
    expect(plain(receipts.slice(1, -1))).toEqual(plain(single.slice(1)));
    const reopened = new FileMemoryStore(all.file, OPTIONS);
    expect((await reopened.list()).map(({ id }) => id)).toEqual([all.bo]);
    expect(await reopened.listLinks()).toEqual([]);
    expect(JSON.stringify(await reopened.listOperations())).not.toContain(TEXT);
  });

  it("does not grow the number of writes with the number of records", {
    timeout: 240_000,
  }, async () => {
    const { store, ids, file, bo } = await seeded("many.json", 200);
    const writes = flushes();
    const receipts = await verifiablyDeleteMemories(store, ids);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(receipts.filter(({ verified, deleted }) => verified && deleted)).toHaveLength(200);
    expect((await new FileMemoryStore(file, OPTIONS).list()).map(({ id }) => id)).toEqual([bo]);
  });

  it("two sets of the same records in opposite orders both end, each with its receipts in its own order", async () => {
    const { store, ids, bo } = await seeded("twice.json");
    const backwards = [...ids].reverse();
    const [first, second] = await Promise.all([
      verifiablyDeleteMemories(store, ids),
      verifiablyDeleteMemories(store, backwards),
    ]);
    expect(first.map(({ recordId }) => recordId)).toEqual(ids);
    expect(second.map(({ recordId }) => recordId)).toEqual(backwards);
    for (const id of ids)
      expect(
        [...first, ...second].filter(({ recordId, deleted }) => recordId === id && deleted),
      ).toHaveLength(1);
    expect((await store.list()).map(({ id }) => id)).toEqual([bo]);
  });

  it("counts a link for the first record of the caller's order, and removes the link of a record that is gone already", async () => {
    for (const [name, turn] of [
      ["forwards.json", (ids: string[]) => ids],
      ["backwards.json", (ids: string[]) => [...ids].reverse()],
    ] as const) {
      const { store, ids, bo } = await seeded(name);
      const between = (await store.listLinks()).find(({ targetId }) => targetId === ids[3])!.id;
      const { id: ofGone } = await store.createLink({
        sourceId: "mem_gone",
        targetId: bo,
        kind: "supports",
      } as never);
      const order = turn(ids);
      const receipts = await verifiablyDeleteMemories(store, [...order, "mem_gone"]);
      const owner = order.find((id) => id === ids[2] || id === ids[3]);
      expect(receipts.filter((receipt) => receipt.cascadedLinkIds.includes(between))).toEqual([
        expect.objectContaining({ recordId: owner }),
      ]);
      expect(receipts.at(-1)?.cascadedLinkIds).toEqual([ofGone]);
      expect(await store.listLinks()).toEqual([]);
    }
  });

  it("counts the log entries of a link with the link, in either order of the records", async () => {
    for (const turned of [false, true]) {
      const counts = [];
      for (const inOneWrite of [false, true]) {
        const { store, ids } = await seeded(`${turned}-${inOneWrite}.json`);
        const order = turned ? [...ids].reverse() : ids;
        const receipts = inOneWrite ? await verifiablyDeleteMemories(store, order) : [];
        if (!inOneWrite)
          for (const id of order) receipts.push(await verifiablyDeleteMemory(store, id));
        counts.push(
          receipts.map((one) => [one.cascadedLinkIds.length, one.auditEntriesRedacted]),
        );
      }
      expect(counts[1]).toEqual(counts[0]);
      // Two entries for each link, its making and its removal, beside that of the record.
      expect(counts[1]).toContainEqual([turned ? 1 : 2, turned ? 3 : 5]);
    }
  });

  it("erases nothing and rejects when the write fails", async () => {
    const { store, ids, file } = await seeded("full.json");
    flushes().mockRejectedValue(new Error("no space left"));
    await expect(verifiablyDeleteMemories(store, ids)).rejects.toThrow("no space left");
    vi.restoreAllMocks();
    expect(await new FileMemoryStore(file, OPTIONS).list()).toHaveLength(7);
    expect((await verifiablyDeleteMemories(store, ids)).every(({ verified }) => verified)).toBe(
      true,
    );
  });
});
