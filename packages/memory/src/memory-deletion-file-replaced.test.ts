import { closeSync, copyFileSync, linkSync, openSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  memoryDeletionReceiptToJson,
  memoryFileUseDuringErase,
  summarizeMemoryDeletionReceipt,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
} from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore } from "./stores/memory.js";

// A receipt that is open only for what another program did with the memory file says no more than that. Synthetic data only.

const dirs: string[] = [];
const held: number[] = [];
afterAll(async () => {
  held.forEach(closeSync);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const FIELDS = {
  scope: "workspace" as const,
  orgId: "acme",
  ownerId: "ada",
  workspaceId: "w",
  tags: [],
  importance: 0.5,
};
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

async function scratch(options: object = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-replaced-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, {
    embedder: null,
    encryption: false,
    ...options,
  } as never);
  return { dir, file, store };
}

/** Another program's save: the content of `from` in a new file at `file`. The file before it stays open, so that no later file gets its number. */
function replaceFile(file: string, from = file): void {
  held.push(openSync(file, "r"));
  copyFileSync(from, `${file}.other-program`);
  renameSync(`${file}.other-program`, file);
}

/** Runs `step` after each delete of one erase, before the erase checks what is left. */
function afterDelete(store: FileMemoryStore, step: () => void): void {
  const remove = store.delete.bind(store);
  store.delete = async (...args) => {
    const deleted = await remove(...args);
    step();
    return deleted;
  };
}

describe("a receipt that is open only because another program replaced the memory file", () => {
  it("is noted for a record this erase removed, and for an id that was already gone", async () => {
    const { file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    afterDelete(store, () => replaceFile(file));

    const first = await verifiablyDeleteMemory(store, id, FAST);
    expect(first).toMatchObject({
      found: true,
      deleted: true,
      verified: false,
      physicalResidualReasons: ["document_identity_changed"],
    });
    expect(memoryFileUseDuringErase(first)).toBe("replaced");
    expect(summarizeMemoryDeletionReceipt(first)).toContain(`memory ${id} erased · `);

    const second = await verifiablyDeleteMemory(store, id, FAST);
    expect(second).toMatchObject({ found: false, deleted: false, verified: false });
    expect(memoryFileUseDuringErase(second)).toBe("replaced");
    expect(summarizeMemoryDeletionReceipt(second)).toBe(
      `memory ${id} not in this file · links cascaded=0 · audit redacted=0 · FILE RESIDUAL ⚠ · VERIFY FAILED ✗`,
    );
  });

  it("is noted for every record of a set", async () => {
    const { file, store } = await scratch();
    const ids = [];
    for (const colour of ["red", "green", "blue"])
      ids.push((await store.put({ ...FIELDS, content: `The ${colour} kayak.` })).id);
    // A set goes in one write, not by `delete`: replace the file each time a receipt reads the operations.
    const listOperations = store.listOperations.bind(store);
    store.listOperations = async (...args) => {
      replaceFile(file);
      return await listOperations(...args);
    };
    const receipts = await verifiablyDeleteMemories(store, ids, FAST);
    expect(
      receipts.map((receipt) => [
        receipt.deleted,
        receipt.verified,
        memoryFileUseDuringErase(receipt),
      ]),
    ).toEqual(ids.map(() => [true, false, "replaced"]));
  });

  it("is noted as a save while only the temporary file of another program is there", async () => {
    const { file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    writeFileSync(`${file}.${process.ppid}.1.0a1b2c3d.tmp`, "{"); // named from a process that runs, so the store leaves it
    const first = await verifiablyDeleteMemory(store, id, FAST),
      second = await verifiablyDeleteMemory(store, id, FAST);
    expect(
      [first, second].map((receipt) => [
        receipt.deleted,
        receipt.verified,
        receipt.physicalResidualReasons,
        memoryFileUseDuringErase(receipt),
      ]),
    ).toEqual([
      [true, false, ["store_temp_present"], "saving"],
      [false, false, ["store_temp_present"], "saving"],
    ]);
    expect(summarizeMemoryDeletionReceipt(second)).toContain(`memory ${id} not in this file · `);
  });

  it("adds no field to the receipt or its JSON", async () => {
    const { file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    afterDelete(store, () => replaceFile(file));
    const receipt = await verifiablyDeleteMemory(store, id, FAST);
    const fields = [
      "protocol",
      "recordId",
      "deletedAt",
      "found",
      "deleted",
      "scope",
      "cascadedLinkIds",
      "danglingLinkIds",
      "auditEntriesRedacted",
      "auditContentResidual",
      "physicalResidual",
      "physicalResidualReason",
      "physicalResidualReasons",
      "tombstonesErased",
      "verified",
    ];
    expect(Object.keys(memoryDeletionReceiptToJson(receipt)).sort()).toEqual([...fields].sort());
    expect(Object.keys(receipt).sort()).toEqual([...fields].sort());
  });
});

describe("any other receipt is not noted", () => {
  it("a verified one, and a copy of a noted one", async () => {
    const { file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    const other = await store.put({ ...FIELDS, content: "The canoe is green." });
    const verified = await verifiablyDeleteMemory(store, id, FAST);
    expect([verified.verified, memoryFileUseDuringErase(verified)]).toEqual([true, undefined]);
    afterDelete(store, () => replaceFile(file));
    const open = await verifiablyDeleteMemory(store, other.id, FAST);
    expect([memoryFileUseDuringErase(open), memoryFileUseDuringErase({ ...open })]).toEqual([
      "replaced",
      undefined,
    ]);
  });

  it("the other program put the record back", async () => {
    const { dir, file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    const older = path.join(dir, "older.json");
    copyFileSync(file, older);
    afterDelete(store, () => replaceFile(file, older));

    const first = await verifiablyDeleteMemory(store, id, FAST);
    expect(first).toMatchObject({ deleted: true, verified: false });
    expect(first.physicalResidualReasons).toContain("document_identity_changed");
    expect(memoryFileUseDuringErase(first)).toBeUndefined();
  });

  it("the other program put an older file back after the erase had looked for the record", async () => {
    const { dir, file, store } = await scratch({ readLog: false });
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    const older = path.join(dir, "older.json");
    copyFileSync(file, older);
    // The erase redacts, looks for the record and reads the operations last: the older file comes back only then.
    const redact = store.redactMemoryOperations.bind(store),
      listOperations = store.listOperations.bind(store);
    let redacted = false;
    store.redactMemoryOperations = async (...args) => {
      const count = await redact(...args);
      redacted = true;
      return count;
    };
    store.listOperations = async (...args) => {
      const operations = await listOperations(...args);
      if (redacted) replaceFile(file, older);
      return operations;
    };

    const receipt = await verifiablyDeleteMemory(store, id, FAST);
    expect(
      (await store.list()).map((record) => record.id),
      "the record is in the file again",
    ).toEqual([id]);
    expect(receipt).toMatchObject({
      deleted: true,
      verified: false,
      auditContentResidual: false,
      physicalResidualReasons: ["document_identity_changed"],
    });
    expect(memoryFileUseDuringErase(receipt)).toBeUndefined();
  });

  it("the file cannot be read at the last look: the receipt is given all the same", async () => {
    const { file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    // The tombstones are the last thing the erase itself reads, so only the look for the note finds an unreadable file.
    const redact = store.redactMemoryOperations.bind(store),
      listTombstones = store.listTombstones.bind(store),
      list = store.list.bind(store);
    let redacted = false,
      unreadable = false;
    store.redactMemoryOperations = async (...args) => {
      const count = await redact(...args);
      redacted = true;
      replaceFile(file);
      return count;
    };
    store.listTombstones = async (...args) => {
      const tombstones = await listTombstones(...args);
      unreadable = redacted;
      return tombstones;
    };
    store.list = async (...args) => {
      if (unreadable) throw new Error("the memory file cannot be read");
      return await list(...args);
    };

    const receipt = await verifiablyDeleteMemory(store, id, FAST);
    expect(unreadable, "the last look was refused").toBe(true);
    expect(receipt).toMatchObject({
      recordId: id,
      deleted: true,
      verified: false,
      physicalResidualReasons: ["document_identity_changed"],
    });
    expect(memoryFileUseDuringErase(receipt)).toBeUndefined();
  });

  it("the record was gone and the other program put it back during the check", async () => {
    const { dir, file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    const older = path.join(dir, "older.json");
    copyFileSync(file, older);
    await verifiablyDeleteMemory(store, id, FAST);
    afterDelete(store, () => replaceFile(file, older));
    const again = await verifiablyDeleteMemory(store, id, FAST);
    expect(again).toMatchObject({ found: false, deleted: false, verified: false });
    expect(memoryFileUseDuringErase(again)).toBeUndefined();
    expect(summarizeMemoryDeletionReceipt(again)).toContain(`memory ${id} NOT erased`);
  });

  it("the file also has a second name, which still holds the record", async () => {
    const { dir, file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    linkSync(file, path.join(dir, "second-name.json"));
    afterDelete(store, () => replaceFile(file));
    const receipt = await verifiablyDeleteMemory(store, id, FAST);
    expect(receipt.physicalResidualReasons).toEqual(
      expect.arrayContaining(["document_identity_changed", "hardlinked_store_file"]),
    );
    expect(memoryFileUseDuringErase(receipt)).toBeUndefined();
  });

  it("another record holds the same text", async () => {
    const { file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    await store.put({ ...FIELDS, content: "The kayak is red." });
    afterDelete(store, () => replaceFile(file));
    const receipt = await verifiablyDeleteMemory(store, id, FAST);
    expect(receipt).toMatchObject({ verified: false, auditContentResidual: true });
    expect(memoryFileUseDuringErase(receipt)).toBeUndefined();
  });

  it("a tenant asks for a record it may not see: the answer does not say whether the id is there", async () => {
    const { file, store } = await scratch();
    const { id } = await store.put({ ...FIELDS, content: "The kayak is red." });
    afterDelete(store, () => replaceFile(file));
    const view = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "ada" });
    for (const asked of [id, "mem_never_there"]) {
      const receipt = await verifiablyDeleteMemory(view, asked, FAST);
      expect(memoryFileUseDuringErase(receipt)).toBeUndefined();
      expect(summarizeMemoryDeletionReceipt(receipt)).toContain(
        `memory ${asked} NOT erased · this tenant may delete no record with this id`,
      );
    }
  });
});
