// The deliverable index on a REAL file: who may read a row, how pre-ownership (legacy) rows are claimed, how a
// row's immutable ancestry is protected, and what a torn or contradictory file does to later reads.

import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileDeliverableIndex, createInMemoryDeliverableIndex, type DeliverableIndexEntry } from "./index-store.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function file(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-index-"));
  dirs.push(dir);
  return path.join(dir, "index.jsonl");
}

const id = (c: string) => `sha256-${c.repeat(64)}`;
const META = { taskId: "t", createdAt: "2026-01-01T00:00:00.000Z", sourcePrompt: "p" };
const lineage = (rootId: string, parentId?: string) =>
  ({ protocol: "omega-deliverable-lineage/v1", rootId, ...(parentId !== undefined ? { parentId } : {}) }) as never;
function entry(c: string, extra: Partial<DeliverableIndexEntry> = {}): DeliverableIndexEntry {
  return { id: id(c), kind: "doc", title: `doc ${c}`, meta: META, ...extra };
}

describe("owner scoping", () => {
  it("stamps the default owner, scopes list/get to the trusted owner, and keeps another owner's row invisible", async () => {
    const idx = createFileDeliverableIndex(file(), { defaultOwnerAccountId: "ws" });
    await idx.put(entry("a"));
    await idx.withOwner("ana", () => idx.put(entry("b")));
    expect((await idx.get(id("a")))?.ownerAccountId).toBe("ws");
    expect((await idx.list({ ownerAccountId: "ana" })).map((e) => e.id)).toEqual([id("b")]);
    expect(await idx.withOwner("ana", () => idx.get(id("a")))).toBeUndefined();
    expect(await idx.canAccess("ana", id("a"))).toBe(false);
    expect(await idx.canAccess("ana", id("b"))).toBe(true);
    // newest first across owners when unscoped
    expect((await idx.list()).map((e) => e.id)).toEqual([id("b"), id("a")]);
  });

  it("refuses a write whose explicit owner contradicts the trusted active owner, and an owner switch inside a context", async () => {
    const idx = createInMemoryDeliverableIndex();
    await expect(idx.withOwner("ana", () => idx.put(entry("a", { ownerAccountId: "bob" })))).rejects.toThrow(/cannot differ/);
    await expect(idx.withOwner("ana", async () => idx.withOwner("bob", async () => 1))).rejects.toThrow(/cannot switch/);
    expect(() => idx.withOwner("  ", async () => 1)).toThrow();
  });

  it.each([
    { kind: "file", make: () => createFileDeliverableIndex(file(), { defaultOwnerAccountId: "ws" }) },
    { kind: "memory", make: () => createInMemoryDeliverableIndex({ defaultOwnerAccountId: "ws" }) }
  ])("keeps the owner of one $kind index out of another index that is used inside it", async ({ make }) => {
    const outer = make();
    const inner = make();
    await outer.withOwner("ana", async () => {
      await inner.put(entry("a"));
      // Another owner in another index is no switch of the owner in this one.
      await inner.withOwner("bob", async () => {
        await Promise.all([inner.put(entry("b")), outer.put(entry("c"))]);
        expect(() => outer.withOwner("bob", async () => 1)).toThrow(/cannot switch/);
      });
      await outer.withOwner("ana", () => outer.put(entry("d")));
      await outer.put(entry("e"));
    });
    expect((await inner.list()).map((row) => row.ownerAccountId)).toEqual(["bob", "ws"]);
    expect((await outer.list()).map((row) => row.ownerAccountId)).toEqual(["ana", "ana", "ana"]);
  });

  it("grants read access to a named account but never ownership (getOwned ignores grants)", async () => {
    const idx = createInMemoryDeliverableIndex();
    await idx.withOwner("ana", () => idx.put(entry("a", { grantedAccountIds: ["bob", " ", "ana", "bob"] })));
    expect(await idx.canAccess("bob", id("a"))).toBe(true);
    expect(await idx.withOwner("bob", () => idx.get(id("a")))).toMatchObject({ ownerAccountId: "ana", grantedAccountIds: ["bob"] });
    expect(await idx.withOwner("bob", () => idx.getOwned(id("a")))).toBeUndefined();
  });
});

describe("legacy (pre-ownership) rows", () => {
  const legacyRow = JSON.stringify(entry("c"));

  it("are invisible to every account when no legacy owner is configured (fail closed)", async () => {
    const p = file();
    writeFileSync(p, `${legacyRow}\n`);
    const idx = createFileDeliverableIndex(p);
    expect(await idx.withOwner("omega-workspace", () => idx.get(id("c")))).toBeUndefined();
    expect(await idx.list({ ownerAccountId: "omega-workspace" })).toEqual([]);
    expect(await idx.withOwner("omega-workspace", () => idx.getOwned(id("c")))).toBeUndefined();
    expect(await idx.canAccess("omega-workspace", id("c"))).toBe(false);
  });

  it("belong to the explicitly configured legacy owner only, and are materialized with that owner", async () => {
    const p = file();
    writeFileSync(p, `${legacyRow}\n`);
    const idx = createFileDeliverableIndex(p, { legacyOwnerAccountId: "ana" });
    expect((await idx.withOwner("ana", () => idx.get(id("c"))))?.ownerAccountId).toBe("ana");
    expect((await idx.list({ ownerAccountId: "ana" })).map((e) => e.id)).toEqual([id("c")]);
    expect(await idx.canAccess("ana", id("c"))).toBe(true);
    expect(await idx.withOwner("bob", () => idx.get(id("c")))).toBeUndefined();
    expect(await idx.canAccess("bob", id("c"))).toBe(false);
    expect((await idx.withOwner("ana", () => idx.getOwned(id("c"))))?.ownerAccountId).toBe("ana");
  });
});

describe("lineage", () => {
  it("rejects a kind change and a changed ancestry for the same id with lineage_conflict", async () => {
    const idx = createFileDeliverableIndex(file());
    await idx.put(entry("a", { lineage: lineage(id("a")) }));
    await expect(idx.put(entry("a", { kind: "sheet" }))).rejects.toMatchObject({ code: "lineage_conflict" });
    await expect(idx.put(entry("a", { lineage: lineage(id("b"), id("c")) }))).rejects.toMatchObject({ code: "lineage_conflict" });
    // the same ancestry is fine, and an incoming row without lineage keeps the stored one
    await idx.put(entry("a", { title: "renamed", lineage: lineage(id("a")) }));
    await idx.put(entry("a", { title: "again" }));
    const got = await idx.get(id("a"));
    expect(got?.title).toBe("again");
    expect(got?.lineage).toEqual(lineage(id("a")));
  });

  it("lets a pre-versioning row be upgraded to its own root but never attached beneath another artifact", async () => {
    const idx = createInMemoryDeliverableIndex();
    await idx.put(entry("a"));
    await expect(idx.put(entry("a", { lineage: lineage(id("b"), id("c")) }))).rejects.toMatchObject({ code: "lineage_conflict" });
    await idx.put(entry("a", { lineage: lineage(id("a")) }));
    expect((await idx.get(id("a")))?.lineage).toEqual(lineage(id("a")));
  });

  it("rejects an invalid envelope (bad protocol, malformed id, root with a parent, child with no parent, self parent)", async () => {
    const idx = createInMemoryDeliverableIndex();
    const bad = [
      { protocol: "nope", rootId: id("a") },
      { protocol: "omega-deliverable-lineage/v1", rootId: "not-a-hash" },
      { protocol: "omega-deliverable-lineage/v1", rootId: id("a"), parentId: id("b") }, // id a IS the root yet has a parent
      { protocol: "omega-deliverable-lineage/v1", rootId: id("b") }, // id a is not the root and has no parent
      { protocol: "omega-deliverable-lineage/v1", rootId: id("b"), parentId: id("a") } // parent is itself
    ];
    for (const l of bad) await expect(idx.put(entry("a", { lineage: l as never }))).rejects.toMatchObject({ code: "invalid_lineage" });
  });

  it("finds the newest member of a lineage for its owner", async () => {
    const idx = createInMemoryDeliverableIndex();
    await idx.put(entry("a", { lineage: lineage(id("a")) }));
    await idx.put(entry("b", { lineage: lineage(id("a"), id("a")) }));
    await idx.put(entry("c", { lineage: lineage(id("a"), id("b")) }));
    expect((await idx.getOwnedLineageHead(id("a")))?.id).toBe(id("c"));
    expect((await idx.getOwnedLineageHead(id("b")))?.id).toBe(id("c"));
    expect(await idx.getOwnedLineageHead(id("d"))).toBeUndefined();
  });
});

describe("a damaged file", () => {
  it("skips a torn last line, survives a reload, and returns rows newest first", async () => {
    const p = file();
    const first = createFileDeliverableIndex(p);
    await first.put(entry("a"));
    await first.put(entry("b"));
    appendFileSync(p, '{"id":"sha256-', "utf8"); // a write cut off mid-line
    const reopened = createFileDeliverableIndex(p);
    expect((await reopened.list()).map((e) => e.id).sort()).toEqual([id("a"), id("b")].sort());
    expect(readFileSync(p, "utf8").split("\n").filter(Boolean).length).toBe(3);
  });

  it("poisons an id whose persisted rows contradict each other: no reads, and a new write is refused", async () => {
    const p = file();
    const row = (extra: object) => JSON.stringify({ ...entry("a"), ownerAccountId: "omega-workspace", ...extra });
    writeFileSync(p, `${row({ lineage: lineage(id("a")) })}\n${row({ kind: "sheet" })}\n`);
    const idx = createFileDeliverableIndex(p);
    expect(await idx.get(id("a"))).toBeUndefined();
    expect(await idx.list()).toEqual([]);
    await expect(idx.put(entry("a"))).rejects.toMatchObject({ code: "invalid_lineage" });
  });
});
