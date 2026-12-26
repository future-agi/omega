import { randomBytes } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inAnotherProgram, killedAtEachStep } from "../killed-write.test-support.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { sweepOrphanedTempFiles } from "../memory-file-durability.js";
import { FileMemoryStore, type FileMemoryStoreOptions } from "./memory.js";
import { foldMemoryJournal, memoryJournalLimits } from "./memory-file-journal.js";

// The opt-in append-only journal of a FileMemoryStore (memory-file-journal.ts): only writing is opt-in; every store reads it.

let dir = "";
const file = () => path.join(dir, "memory.json");
const journal = () => `${file()}.journal`;
const key = randomBytes(32);
const sealed = (options: FileMemoryStoreOptions = {}) =>
  new FileMemoryStore(file(), { encryption: { key }, ...options });
const clear = (options: FileMemoryStoreOptions = {}) =>
  new FileMemoryStore(file(), { encryption: false, ...options });
let turn = 0;
const record = (content = `turn ${turn} ${randomBytes(4).toString("hex")}`) => ({
  scope: "session" as const,
  agentId: "omega-chat",
  sessionId: "s1",
  content,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { turnRole: turn++ % 2 === 0 ? "user" : "assistant" },
});
const lines = async (): Promise<string[]> =>
  (await readFile(journal(), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
const exists = (target: string) =>
  lstat(target).then(
    () => true,
    () => false,
  );
const contents = async (store: FileMemoryStore) =>
  (await store.list()).map((saved) => saved.content).sort();
const documentJson = async () =>
  JSON.parse(await readFile(file(), "utf8")) as Record<string, unknown>;
/** Where the store keeps its files (the store resolves its folder once, so this is the real path). */
const reported = (store: FileMemoryStore, name: string) =>
  path.join(path.dirname(store.loadReport()!.path), name);

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-memory-journal-"));
  turn = 0;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("a store without the option (the default)", () => {
  it("writes no journal, and a clear document carries no journal key", async () => {
    const store = clear();
    for (let n = 0; n < 3; n += 1) await store.put(record());
    expect(await exists(journal())).toBe(false);
    expect(Object.keys(await documentJson())).toEqual([
      "version",
      "records",
      "blocks",
      "links",
      "operationsInMutationOrder",
      "operations",
    ]);
  });

  it("reads the option as own data only", async () => {
    const store = sealed(Object.create({ journal: true }) as FileMemoryStoreOptions);
    for (let n = 0; n < 3; n += 1) await store.put(record());
    expect(await exists(journal())).toBe(false);
    expect(memoryJournalLimits(undefined)).toBeUndefined();
    expect(memoryJournalLimits(false)).toBeUndefined();
    expect(memoryJournalLimits(true)).toEqual({ maxEntries: 256, maxBytes: 1024 * 1024 });
    expect(memoryJournalLimits({ maxEntries: 0, maxBytes: 4096 })).toEqual({
      maxEntries: 256,
      maxBytes: 4096,
    });
  });
});

describe("a store with the option", () => {
  it("appends an additive write as one line and leaves the document as it was", async () => {
    const store = sealed({ journal: true });
    await store.put(record()); // the first write creates the document: a line needs a document version to build on
    const before = await readFile(file()),
      inode = (await stat(file())).ino;
    await store.put(record());
    await store.put(record());
    expect(await lines()).toHaveLength(2);
    if (process.platform !== "win32") expect((await stat(journal())).mode & 0o777).toBe(0o600);
    expect((await readFile(file())).equals(before)).toBe(true);
    expect((await stat(file())).ino).toBe(inode);
    for (const line of await lines())
      expect(Object.keys(JSON.parse(line) as object)).toEqual([
        "v",
        "seq",
        "base",
        "doc",
        "iv",
        "tag",
        "data",
      ]);
    expect(await readFile(journal(), "utf8")).not.toContain("turn "); // sealed: no record text in the journal's bytes
    const all = await contents(store);
    expect(await contents(sealed())).toEqual(all); // a store without the option reads it
    expect(await contents(sealed({ journal: true }))).toEqual(all);
    expect(all).toHaveLength(3);
  });

  it("puts the two records of one shared write in one line", async () => {
    const store = sealed({ journal: true });
    await store.put(record());
    await Promise.all([store.put(record()), store.put(record())]);
    expect(await lines()).toHaveLength(1);
    expect(await contents(sealed())).toHaveLength(3);
  });

  it("is seen by another store object through the stamp, though the document did not change", async () => {
    const writer = sealed({ journal: true }),
      reader = sealed();
    await writer.put(record());
    expect(await reader.list()).toHaveLength(1);
    await writer.put(record());
    expect(await reader.list()).toHaveLength(2);
  });

  it("rewrites the document on the write that would pass its limit, and lists the journal it took in", async () => {
    const store = clear({ journal: { maxEntries: 2 } });
    await store.put(record());
    await store.put(record());
    await store.put(record());
    expect(await lines()).toHaveLength(2);
    await store.put(record()); // the third entry would pass the limit
    expect((await stat(journal())).size).toBe(0);
    const document = await documentJson();
    expect(document.records).toHaveLength(4);
    expect(document.journalFolded).toMatchObject({ seq: 2 });
    await store.put(record());
    expect(await lines()).toHaveLength(1);
    expect(await contents(clear())).toHaveLength(5);
  });

  it("rewrites the document for a write that is not additive, taking the journal in", async () => {
    const store = sealed({ journal: true });
    await store.put(record());
    const kept = await store.put(record("kept"));
    const gone = await store.put(record("removed"));
    expect(await lines()).toHaveLength(2);
    await store.delete(gone.id);
    expect((await stat(journal())).size).toBe(0);
    expect(await contents(sealed())).toEqual(expect.arrayContaining(["kept"]));
    expect(await contents(sealed())).not.toContain("removed");
    expect((await sealed().list()).map((saved) => saved.id)).toContain(kept.id);
  });

  it("writes the whole document first over a sealed document with no identity", async () => {
    await sealed().put(record());
    const envelope = JSON.parse(await readFile(file(), "utf8")) as Record<string, unknown>;
    delete envelope.documentId;
    delete envelope.documentIdTag;
    await writeFile(file(), `${JSON.stringify(envelope)}\n`);
    const store = sealed({ journal: true });
    await store.put(record());
    expect(await exists(journal())).toBe(false); // that write gave the document its identity
    await store.put(record());
    expect(await lines()).toHaveLength(1);
    expect(await contents(sealed())).toHaveLength(3);
  });
});

describe("a store that reads a journal (whatever its option)", () => {
  it("takes the journal in on its next write and empties it", async () => {
    const writer = clear({ journal: true });
    await writer.put(record());
    await writer.put(record("journaled one"));
    await writer.put(record("journaled two"));
    expect(await lines()).toHaveLength(2);
    const other = clear();
    expect(await contents(other)).toEqual(
      expect.arrayContaining(["journaled one", "journaled two"]),
    );
    await other.put(record());
    expect((await stat(journal())).size).toBe(0);
    expect((await documentJson()).records).toHaveLength(4);
    expect(await contents(clear({ journal: true }))).toHaveLength(4);
  });

  it("does not replay a torn line, and the next append cuts it", async () => {
    const store = clear({ journal: true });
    await store.put(record());
    await store.put(record("one"));
    await store.put(record("two"));
    const valid = await readFile(journal());
    await writeFile(journal(), Buffer.concat([valid, Buffer.from('{"v":1,"seq":3,"base":"')]));
    expect(await contents(clear())).toHaveLength(3);
    const again = clear({ journal: true });
    await again.put(record("three"));
    const after = await lines();
    expect(after).toHaveLength(3);
    for (const line of after) JSON.parse(line);
    expect(await contents(clear())).toEqual(expect.arrayContaining(["one", "two", "three"]));
  });

  it("stops at a gap or a reordered line", async () => {
    const store = clear({ journal: true });
    await store.put(record());
    await store.put(record("first"));
    await store.put(record("second"));
    await store.put(record("third"));
    const [one, two, three] = await lines();
    await writeFile(journal(), `${one}\n${three}\n`);
    expect(await contents(clear())).toEqual(expect.arrayContaining(["first"]));
    expect(await contents(clear())).toHaveLength(2);
    await writeFile(journal(), `${two}\n${one}\n`);
    expect(await contents(clear())).toHaveLength(1);
  });

  it("refuses a line from another store sealed with the same key, and never replays it", async () => {
    const a = path.join(dir, "a.json"),
      b = path.join(dir, "b.json");
    const storeA = new FileMemoryStore(a, { encryption: { key }, journal: true }),
      storeB = new FileMemoryStore(b, { encryption: { key }, journal: true });
    await storeA.put(record("a0"));
    await storeA.put(record("a1"));
    await storeB.put(record("b0"));
    await storeB.put(record("b1"));
    const lineA = await readFile(`${a}.journal`, "utf8"),
      lineB = await readFile(`${b}.journal`, "utf8");
    await writeFile(`${a}.journal`, `${lineA}${lineB}`); // B's line, numbered 1, after A's line 1
    expect(
      (await new FileMemoryStore(a, { encryption: { key } }).list())
        .map((saved) => saved.content)
        .sort(),
    ).toEqual(["a0", "a1"]);
    await writeFile(`${a}.journal`, lineB); // only B's line
    const readerA = new FileMemoryStore(a, { encryption: { key } });
    expect((await readerA.list()).map((saved) => saved.content)).toEqual(["a0"]);
    expect(readerA.loadReport()?.staleJournals).toEqual([reported(readerA, "a.json.journal")]);
  });

  it("treats the lines a rewrite took in as taken in when that rewrite crashed before emptying the journal", async () => {
    const store = sealed({ journal: true });
    await store.put(record());
    await store.put(record());
    await store.put(record());
    const left = await readFile(journal());
    await sealed().put(record()); // a whole rewrite: it takes the two lines in and empties the journal
    await writeFile(journal(), left); // as if it crashed between the rename and the truncate
    const reader = sealed();
    expect(await reader.list()).toHaveLength(4);
    expect(reader.loadReport()?.staleJournals).toBeUndefined();
    await sealed({ journal: true }).put(record());
    expect(await lines()).toHaveLength(1); // the taken-in lines were cut, the new one appended
    expect((await readdir(dir)).filter((name) => name.includes(".stale-"))).toEqual([]);
    expect(await sealed().list()).toHaveLength(5);
  });

  it("leaves the document and journal as they were when a rewrite crashed before its rename; the temp sweep leaves journals alone", async () => {
    const store = sealed({ journal: true });
    await store.put(record());
    await store.put(record());
    const temp = `${file()}.999999.1.abcdef01.tmp`;
    await writeFile(temp, "partial");
    await writeFile(`${file()}.journal.stale-0123abcd`, "kept\n");
    expect(await sealed().list()).toHaveLength(2);
    await sweepOrphanedTempFiles(file(), 0); // the temp sweep under the lock
    expect(await exists(temp)).toBe(false);
    expect(await exists(journal())).toBe(true);
    expect(await exists(`${file()}.journal.stale-0123abcd`)).toBe(true);
  });

  it("never replays a journal written over a document an older release rewrote, and moves it aside on the next write", async () => {
    const store = clear({ journal: true });
    await store.put(record());
    await store.put(record("only in the journal"));
    const document = await documentJson();
    (document.records as unknown[]).push({
      ...(document.records as Record<string, unknown>[])[0],
      id: "mem_written_by_old_release",
      content: "old release",
    });
    await writeFile(file(), `${JSON.stringify(document, null, 2)}\n`); // a writer that does not read the journal
    const reader = clear();
    expect(await contents(reader)).not.toContain("only in the journal");
    expect(reader.loadReport()?.staleJournals).toEqual([reported(reader, "memory.json.journal")]);
    const writer = clear({ journal: true });
    await writer.put(record());
    const aside = (await readdir(dir)).filter((name) =>
      name.startsWith("memory.json.journal.stale-"),
    );
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(/^memory\.json\.journal\.stale-[0-9a-f]{8}$/);
    expect(await readFile(path.join(dir, aside[0]!), "utf8")).toContain("only in the journal");
    if (process.platform !== "win32")
      expect((await stat(path.join(dir, aside[0]!))).mode & 0o777).toBe(0o600);
    expect(writer.loadReport()?.staleJournals).toEqual([reported(writer, aside[0]!)]);
    expect(await contents(clear())).not.toContain("only in the journal");
  });

  it("moves aside a journal found beside no document instead of emptying it", async () => {
    const store = clear({ journal: true });
    await store.put(record());
    await store.put(record("left behind"));
    await rm(file());
    await clear({ journal: true }).put(record());
    const aside = (await readdir(dir)).filter((name) =>
      name.startsWith("memory.json.journal.stale-"),
    );
    expect(aside).toHaveLength(1);
    expect(await readFile(path.join(dir, aside[0]!), "utf8")).toContain("left behind");
  });

  it("lets a restore replace a damaged document, and moves the journal beside it aside", async () => {
    const store = clear({ journal: true });
    await store.put(record("in the backup"));
    const backup = await store.exportSnapshot();
    await store.put(record("only in the journal"));
    expect(await lines()).toHaveLength(2); // the export's log entry, then the put
    await writeFile(file(), "{"); // the document is damaged
    await clear().restoreSnapshot(backup);
    expect(await contents(clear())).toEqual(["in the backup"]);
    const aside = (await readdir(dir)).filter((name) =>
      name.startsWith("memory.json.journal.stale-"),
    );
    expect(aside).toHaveLength(1);
    expect(await readFile(path.join(dir, aside[0]!), "utf8")).toContain("only in the journal");
  });

  it("drops the journal's entries with a restore that replaces the document, as it drops the document's", async () => {
    const store = sealed({ journal: true });
    await store.put(record("in the backup"));
    const backup = await store.exportSnapshot();
    await store.put(record("after the backup"));
    expect(await lines()).toHaveLength(2); // the export's log entry, then the put
    await sealed({ journal: true }).restoreSnapshot(backup);
    expect((await stat(journal())).size).toBe(0);
    expect(await contents(sealed())).toEqual(["in the backup"]);
    expect((await readdir(dir)).filter((name) => name.includes(".stale-"))).toEqual([]);
  });

  it("refuses a journal that is a link or has a second name", async () => {
    const store = sealed({ journal: true });
    await store.put(record());
    await store.put(record());
    if (process.platform === "win32") return;
    const real = path.join(dir, "elsewhere.journal");
    await link(journal(), real);
    await expect(sealed().list()).rejects.toMatchObject({ reason: "target_is_hardlinked" });
    await rm(journal());
    await symlink(real, journal());
    await expect(sealed().list()).rejects.toMatchObject({ reason: "target_is_symlink" });
  });
});

describe("an erase", () => {
  it("rewrites the document, empties the journal, and verifies", async () => {
    const store = sealed({ journal: true });
    await store.put(record());
    const target = await store.put(record("ERASE_ME_JOURNALED"));
    expect(await lines()).toHaveLength(1);
    const receipt = await verifiablyDeleteMemory(store, target.id, { verifyAttempts: 1 });
    expect(receipt.verified).toBe(true);
    expect((await stat(journal())).size).toBe(0);
  });

  it("scans the journals moved aside, and does not verify while one holds the erased record", async () => {
    const store = clear({ journal: true });
    await store.put(record());
    const target = await store.put(record("STALE_COPY"));
    const document = await documentJson();
    (document.records as unknown[]).push({
      ...(document.records as Record<string, unknown>[])[0],
      id: "mem_old_release",
    });
    await writeFile(file(), `${JSON.stringify(document, null, 2)}\n`);
    await clear({ journal: true }).put(record()); // moves the journal aside
    const receipt = await verifiablyDeleteMemory(clear(), target.id, { verifyAttempts: 1 });
    expect(receipt).toMatchObject({
      verified: false,
      auditVerificationReason:
        "File erasure is incomplete: associated audit payload remains on disk.",
    });
  });
});

describe("a journal entry's log marks", () => {
  it("keeps the organization stamps of its log entries through replay and the rewrite", async () => {
    const tenancy = { tenancy: "multi-tenant" as const };
    const store = clear({ journal: true, ...tenancy });
    await store.put({ ...record(), orgId: "org-a" });
    await store.put({ ...record(), orgId: "org-a" });
    expect(await lines()).toHaveLength(1);
    const entry = (
      JSON.parse((await lines())[0]!) as {
        entry: { operations: Array<{ id: string }>; loggedEntryOrgs?: Record<string, string> };
      }
    ).entry;
    expect(entry.loggedEntryOrgs?.[entry.operations[0]!.id]).toBe("org-a");
    await clear(tenancy).put({ ...record(), orgId: "org-a" }); // a store without the option takes it in
    const stamps = (await documentJson()).loggedEntryOrgs as Record<string, string>;
    expect(stamps[entry.operations[0]!.id]).toBe("org-a");
    expect(Object.values(stamps).every((org) => org === "org-a")).toBe(true);
    expect(Object.keys(stamps)).toHaveLength(
      ((await documentJson()).operations as unknown[]).length,
    );
  });
});

describe("foldMemoryJournal", () => {
  it("skips an id the document or an earlier entry holds, and is a no-op twice", () => {
    const raw = {
      version: 2,
      records: [{ id: "a", content: "held" }],
      blocks: [],
      links: [],
      operations: [{ id: "op-a" }],
    };
    const entry = {
      records: [{ id: "a", content: "again" }, { id: "b" }],
      blocks: [],
      links: [],
      operations: [{ id: "op-a" }, { id: "op-b" }],
      loggedEntryOrgs: { "op-a": "x", "op-b": "org" },
    };
    const once = foldMemoryJournal(raw, [entry, entry]) as typeof raw & {
      loggedEntryOrgs: Record<string, string>;
    };
    expect(once.records).toEqual([{ id: "a", content: "held" }, { id: "b" }]);
    expect(once.operations).toEqual([{ id: "op-a" }, { id: "op-b" }]);
    expect(once.loggedEntryOrgs).toEqual({ "op-b": "org" });
    expect(raw.records).toHaveLength(1); // the document read is not changed
    expect(foldMemoryJournal(once, [entry])).toEqual(once);
  });
});

describe("two programs on one memory file", () => {
  const source = `export * from "./src/stores/memory.ts";`;

  it("loses nothing when one journals and the other rewrites the whole document at the same time", {
    timeout: 60_000,
  }, async () => {
    const mine = Array.from({ length: 12 }, (_, n) => `journaled ${n}`),
      theirs = Array.from({ length: 12 }, (_, n) => `whole ${n}`);
    const store = new FileMemoryStore(file(), { journal: true });
    await store.put(record("first"));
    const work =
      "for (const content of given) await store.put({ scope: 'session', agentId: 'omega-chat', sessionId: 's1', content, tags: [], importance: 0.3 });";
    await Promise.all([
      (async () => {
        for (const content of mine) await store.put(record(content));
      })(),
      inAnotherProgram(dir, source, file(), work, theirs),
    ]);
    expect(await contents(new FileMemoryStore(file()))).toEqual(
      ["first", ...mine, ...theirs].sort(),
    );
  });

  // `saved`: records the store held before the killed program's write; with 2 of them that write appends line 2, with 3 it rewrites the document.
  it.each([
    [2, "an append"],
    [3, "the rewrite at the limit"],
  ])(
    "keeps every saved record wherever the program is killed in %s-record %s",
    { timeout: 120_000 },
    async (saved) => {
      const place = path.join(dir, `run-${saved}`),
        start = path.join(place, "start");
      await mkdir(start, { recursive: true });
      const seeded = new FileMemoryStore(path.join(start, "memory.json"), {
        journal: { maxEntries: 2 },
      });
      const names = Array.from({ length: saved }, (_, n) => `saved ${n}`);
      for (const content of names) await seeded.put(record(content));
      const work =
        "const journaling = new memory.FileMemoryStore(file, { journal: { maxEntries: 2 } }); await journaling.put({ scope: 'session', agentId: 'omega-chat', sessionId: 's1', content: 'new', tags: [], importance: 0.3 });";
      const { killed, whole } = await killedAtEachStep(place, source, work, null, async (left) => {
        const store = new FileMemoryStore(left);
        const found = (await store.list()).map((one) => one.content).sort();
        return { found, stale: store.loadReport()?.staleJournals?.length ?? 0 };
      });
      expect(whole).toEqual({ found: ["new", ...names].sort(), stale: 0 });
      expect(killed.length).toBeGreaterThan(0);
      for (const one of killed) {
        expect(one.found.filter((content) => content !== "new")).toEqual(names);
        expect(one.stale).toBe(0);
      }
    },
  );
});

describe("a journal append the disk takes in part", () => {
  type Write = (
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesWritten: number }>;
  /** The prototype every `FileHandle` of this process shares: its `write` is the one the append calls. */
  const fileHandles = async (): Promise<{ write: Write }> => {
    const handle = await open(file(), "r");
    try {
      return Object.getPrototypeOf(handle) as { write: Write };
    } finally {
      await handle.close();
    }
  };

  it("continues a short write until the whole line is written", async () => {
    const store = sealed({ journal: true });
    await store.put(record("first"));
    const prototype = await fileHandles(),
      write = prototype.write,
      taken: number[] = [];
    const spy = vi.spyOn(prototype, "write").mockImplementation(function (
      this: unknown,
      buffer,
      offset,
      length,
      position,
    ) {
      const part = taken.length === 0 ? Math.max(1, Math.floor(length / 3)) : length; // the first write takes a third of the line, without an error
      taken.push(part);
      return write.call(this, buffer, offset, part, position);
    });
    try {
      await store.put(record("written in parts"));
    } finally {
      spy.mockRestore();
    }
    expect(taken.length).toBeGreaterThan(1);
    expect(await lines()).toHaveLength(1);
    expect(await contents(sealed())).toEqual(["first", "written in parts"]);
  });

  it("fails the write when the disk takes no byte, and the next append cuts what it left", async () => {
    const store = sealed({ journal: true });
    await store.put(record("first"));
    const prototype = await fileHandles(),
      write = prototype.write;
    let calls = 0;
    const spy = vi.spyOn(prototype, "write").mockImplementation(async function (
      this: unknown,
      buffer,
      offset,
      length,
      position,
    ) {
      calls += 1;
      if (calls === 1) return write.call(this, buffer, offset, Math.floor(length / 2), position); // half the line lands
      return { bytesWritten: 0 }; // then the disk takes nothing more
    });
    try {
      await expect(store.put(record("never acknowledged"))).rejects.toThrow(/made no progress/);
    } finally {
      spy.mockRestore();
    }
    expect(await contents(sealed())).toEqual(["first"]); // the torn half line is not replayed
    await store.put(record("after"));
    expect(await lines()).toHaveLength(1);
    expect(await contents(sealed())).toEqual(["after", "first"]);
  });
});

describe("a document whose bytes begin with a NUL (zeroed or damaged)", () => {
  // A store text that carries a journal begins with a NUL too: such a document must never be taken for one, and is refused as before.
  it.each([
    ["zeroed", Buffer.alloc(64)],
    ["two NULs then JSON", Buffer.from('\u0000\u0000{"version":2,"records":[]}')],
    [
      "shaped like a store text with a journal",
      Buffer.from('\u00000\u0000{"version":2,"records":[]}'),
    ],
  ])("is refused, read and written, and left as it was: %s", async (_name, bytes) => {
    for (const make of [
      () => clear(),
      () => clear({ journal: true }),
      () => sealed(),
      () => sealed({ journal: true }),
    ]) {
      await writeFile(file(), bytes);
      await expect(make().list()).rejects.toThrow();
      await expect(make().put(record())).rejects.toThrow();
      expect((await readFile(file())).equals(bytes)).toBe(true);
      expect(await exists(journal())).toBe(false);
    }
  });
});
