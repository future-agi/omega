/**
 * Integrity of what the record stores hand out about their own contents:
 *
 *   cap:370  restoreSnapshot refuses a bundle whose content no longer matches its fingerprint;
 *   cap:354  the operation log's `beforeSha256`/`afterSha256` fields are real SHA-256 digests.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemorySnapshotFingerprintError,
  canonicalMemoryJson,
  memorySnapshotBundleFingerprint,
  type MemoryConnector,
  type MemorySnapshotBundle
} from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const terms = { scope: "workspace", workspaceId: "acme", kind: "semantic", importance: 0.6, tags: [] } as const;

async function stores(): Promise<Array<[string, MemoryConnector]>> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-snapshot-integrity-"));
  dirs.push(dir);
  return [
    ["InMemoryMemoryStore", new InMemoryMemoryStore()],
    ["FileMemoryStore", new FileMemoryStore(path.join(dir, "memory.json"))]
  ];
}

describe("restoreSnapshot checks the bundle against its fingerprint", () => {
  it("restores an unmarked legacy bundle with its original FNV fingerprint", async () => {
    for (const [name, store] of await stores()) {
      await store.put({ ...terms, content: "legacy" });
      const exported = await store.exportSnapshot();
      const { fingerprintVersion: _version, ...legacy } = exported;
      const fingerprint = memorySnapshotBundleFingerprint(legacy);
      expect(fingerprint, name).toMatch(/^[0-9a-f]{8}$/);
      await store.restoreSnapshot({ ...legacy, fingerprint, id: `memb_${fingerprint}` });
      expect((await store.list()).map((record) => record.content), name).toEqual(["legacy"]);
    }
  });

  it("rejects an unsupported fingerprint version even with the mismatch override", async () => {
    for (const [name, store] of await stores()) {
      const bundle = await store.exportSnapshot();
      const unknown = { ...bundle, fingerprintVersion: "sha256-v99" } as unknown as MemorySnapshotBundle;
      await expect(store.restoreSnapshot(unknown, { allowFingerprintMismatch: true }), name).rejects.toThrow(/Unsupported/);
    }
  });

  it("optionally chains the complete operation log and verifies it on restore", async () => {
    for (const [name, store] of await stores()) {
      await store.put({ ...terms, content: "audit first" });
      await store.put({ ...terms, content: "audit second" });
      const bundle = await store.exportSnapshot({ includeOperationChain: true } as never);
      const chain = (bundle as MemorySnapshotBundle & { operationChain?: { version: string; hashes: string[]; head: string } }).operationChain;
      expect(chain?.version, name).toBe("sha256-v2");
      expect(chain?.hashes, name).toHaveLength(bundle.operations.length);
      expect(chain?.head, name).toBe(chain?.hashes.at(-1));
      await store.restoreSnapshot(JSON.parse(JSON.stringify(bundle)), { replaceOperations: true });
      for (const operations of [
        bundle.operations.slice(1),
        bundle.operations.slice(0, -1),
        [...bundle.operations].reverse(),
        bundle.operations.map((op, i) => i === 0 ? { ...op, after: { ...op.after, content: "tampered" } } : op)
      ]) {
        const edited = { ...bundle, operations };
        // A caller who recomputes the outer hash must still repair the operation chain explicitly.
        const fingerprint = memorySnapshotBundleFingerprint(edited);
        await expect(store.restoreSnapshot({ ...edited, fingerprint }, { replaceOperations: true }), name)
          .rejects.toThrow(/operation chain/);
      }
      expect((await store.exportSnapshot()).operationChain, name).toBeUndefined();
    }
  });

  it("exports versioned SHA-256 bundle fingerprints", async () => {
    for (const [name, store] of await stores()) {
      const bundle = await store.exportSnapshot();
      expect(bundle, name).toMatchObject({ fingerprintVersion: "sha256-v2" });
      expect(bundle.fingerprint, name).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it.each(["edit", "remove"])("refuses an operation %s even when the last operation id is unchanged", async (mode) => {
    for (const [name, store] of await stores()) {
      await store.put({ ...terms, content: "original" });
      const bundle = JSON.parse(JSON.stringify(await store.exportSnapshot())) as MemorySnapshotBundle;
      const operations = mode === "remove"
        ? bundle.operations.slice(1)
        : bundle.operations.map((op, i) => i === 0 ? { ...op, after: { ...op.after, content: "tampered" } } : op);
      const edited = { ...bundle, operations };
      await expect(store.restoreSnapshot(edited, { replaceOperations: true }), name)
        .rejects.toBeInstanceOf(MemorySnapshotFingerprintError);
      expect((await store.list()).map((record) => record.content), name).toEqual(["original"]);
    }
  });

  it("refuses an edited bundle and leaves the store as it was", async () => {
    for (const [name, store] of await stores()) {
      await store.put({ ...terms, content: "Acme pays net 30." });
      const bundle = await store.exportSnapshot();
      const edited: MemorySnapshotBundle = {
        ...bundle,
        records: bundle.records.map((record) => ({ ...record, content: "Acme pays net 5." }))
      };
      await expect(store.restoreSnapshot(edited), name).rejects.toBeInstanceOf(MemorySnapshotFingerprintError);
      expect((await store.list()).map((record) => record.content), name).toEqual(["Acme pays net 30."]);
    }
  });

  it("restores an unedited bundle, also after a JSON round trip", async () => {
    for (const [name, store] of await stores()) {
      await store.put({ ...terms, content: "Acme pays net 30.", metadata: { source: "crm" } });
      const bundle = JSON.parse(JSON.stringify(await store.exportSnapshot())) as MemorySnapshotBundle;
      expect(memorySnapshotBundleFingerprint(bundle), name).toBe(bundle.fingerprint);
      await store.put({ ...terms, content: "Globex pays net 60." });
      await store.restoreSnapshot(bundle);
      expect((await store.list()).map((record) => record.content), name).toEqual(["Acme pays net 30."]);
    }
  });

  it("restores an edited bundle when the caller passes allowFingerprintMismatch", async () => {
    for (const [name, store] of await stores()) {
      await store.put({ ...terms, content: "Acme pays net 30." });
      const bundle = await store.exportSnapshot();
      const edited = { ...bundle, records: bundle.records.map((record) => ({ ...record, content: "Acme pays net 5." })) };
      await store.restoreSnapshot(edited, { allowFingerprintMismatch: true });
      expect((await store.list()).map((record) => record.content), name).toEqual(["Acme pays net 5."]);
    }
  });
});

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("operation-log content fingerprints are SHA-256", () => {
  it("a redacted delete records sha256 of the record's canonical JSON", async () => {
    for (const [name, store] of await stores()) {
      const record = await store.put({ ...terms, content: "Customer card ends 4242." });
      const [put] = await store.listOperations({ kind: "record.put" });
      await store.delete(record.id, { redactContent: true });
      const [entry] = await store.listOperations({ kind: "record.delete" });
      const digest = entry?.metadata?.beforeSha256;
      expect(digest, name).toMatch(/^[0-9a-f]{64}$/);
      expect(digest, name).toBe(sha256(canonicalMemoryJson(put!.after!)));
    }
  });

  it("redacting the log keeps a keyed digest of the removed content in a store with a data key, and none in a store without one", async () => {
    for (const [name, store] of await stores()) {
      const record = await store.put({ ...terms, content: "Customer card ends 4242." });
      const [put] = await store.listOperations({ kind: "record.put" });
      const after = put!.after!;
      await (store as unknown as { redactMemoryOperations(id: string): Promise<number> }).redactMemoryOperations(record.id);
      const [redacted] = await store.listOperations({ kind: "record.put" });
      expect(redacted?.after, name).toBeUndefined();
      if (name === "InMemoryMemoryStore") expect(redacted?.metadata, name).toEqual({ redacted: true });
      else {
        expect(redacted?.metadata?.afterSha256, name).toMatch(/^[0-9a-f]{64}$/);
        expect(redacted?.metadata?.afterSha256, name).not.toBe(sha256(canonicalMemoryJson(after))); // the HMAC of that digest under the store's key, not the digest
      }
    }
  });
});
