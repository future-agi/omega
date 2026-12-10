import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  createMemorySnapshotBundle, createTenantScopedMemoryStore, FileMemoryStore, InMemoryMemoryStore,
  memoryChainReanchorVerifier, memoryContentSha256, memoryOperationChain, memoryOperationHasErasureContent, redactMemoryOperationContent,
  verifiablyDeleteMemory, verifyMemoryOperationChain,
  type MemoryConnector, type MemoryOperation, type MemoryStore, type MemoryTenancy
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const identity = { ownerId: "erasure-owner", orgId: "erasure-org" };
const actor = { agentId: "erasure-agent", userId: "erasure-user", metadata: { note: "private actor note", nested: { labels: ["private audit label"] } } };
const input = { ...identity, scope: "user" as const, content: "private record text", tags: [], importance: 0.5 };

async function open(backend: string, tenancy: MemoryTenancy) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-redaction-contract-")); dirs.push(dir);
  const file = path.join(dir, backend === "sqlite" ? "memory.db" : "memory.json");
  const store = backend === "memory" ? new InMemoryMemoryStore({ tenancy }) : backend === "file"
    ? new FileMemoryStore(file, { tenancy }) : await SqliteMemoryStore.open(file, { tenancy });
  return { store, file, close: () => { if (store instanceof SqliteMemoryStore) store.close(); } };
}

function view(store: MemoryConnector, tenancy: MemoryTenancy, boundary: string): MemoryStore {
  const target = boundary === "tenant" ? createTenantScopedMemoryStore(store, identity, { tenancy }) : store;
  return new Proxy(target, { get(inner, key) {
    if (key === "list" && boundary === "administrator") return (scope: Parameters<MemoryStore["list"]>[0]) => inner.list(scope, { allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => inner.delete(id, { ...opts, actor, ...(boundary === "administrator" ? { allTenants: true } : {}) });
    const value = Reflect.get(inner, key); return typeof value === "function" ? value.bind(inner) : value;
  } });
}

// What an erase keeps of a digest, by backend. SQLite holds no key and keeps none (its arms assert the bare marker). A sealed file store keeps an HMAC-SHA256 of it under
// a per-field subkey of its data key (the keyfile beside it). An in-memory store has no data key and keeps none.
async function kept(backend: string, file: string, field: string, plain: string): Promise<string | undefined> {
  if (backend === "memory") return undefined;
  const key = Buffer.from((await readFile(`${file}.key`, "utf8")).trim(), "base64");
  return createHmac("sha256", createHmac("sha256", key).update(`omega.memory.erased-digest.v1/${field}`, "utf8").digest()).update(plain, "utf8").digest("hex");
}
async function digestsOf(backend: string, file: string, plain: Record<string, string>, subset = false): Promise<Record<string, string | boolean>> {
  const out: Record<string, string | boolean> = { redacted: true };
  for (const [field, value] of Object.entries(plain)) { const digest = await kept(backend, file, field, value); if (digest !== undefined) out[field] = digest; }
  if (backend === "file" && Object.keys(out).length > 1 && subset) out.keyedDigests = expect.stringMatching(/^[0-9a-f]{64}$/) as unknown as string; // the stub holds more digests than the ones named, and its tag covers all of them
  else if (backend === "file" && Object.keys(out).length > 1) {
    const key = Buffer.from((await readFile(`${file}.key`, "utf8")).trim(), "base64");
    const digests = Object.entries(out).filter(([name]) => name !== "redacted").sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    out.keyedDigests = createHmac("sha256", createHmac("sha256", key).update("omega.memory.erased-digest.v1/keyedDigests", "utf8").digest()).update(digests.map(([name, value]) => `${name}:${String(value)}`).join("\n"), "utf8").digest("hex"); // the keyed tag the store writes over the retained digests
  }
  return out;
}

// Releases before the SHA-256 audit digests wrote an 8-hex FNV-1a fingerprint under beforeSha256/afterSha256 and kept
// raw actor ids and caller metadata beside it. A later erasure pass must keep those fingerprints byte for byte.
// The entries precede `before` in time, so every store (the SQLite and reloaded file logs order by time) lists them first.
const legacyNote = "legacy caller audit note";
function legacyEntries(memoryId: string, before: string): MemoryOperation[] {
  const at = (seconds: number) => new Date(Date.parse(before) - seconds * 1000).toISOString();
  return [
    { id: "legacy-stub", kind: "record.put", createdAt: at(3), memoryId, metadata: { redacted: true, afterSha256: "1a2b3c4d" } },
    { id: "legacy-actor", kind: "record.delete", createdAt: at(2), memoryId, actorAgentId: actor.agentId,
      metadata: { redacted: true, beforeSha256: "5e6f7a8b" } },
    { id: "legacy-noted", kind: "record.temporal", createdAt: at(1), memoryId,
      metadata: { redacted: true, beforeSha256: "0a1b2c3d", afterSha256: "4e5f6a7b", note: legacyNote } }
  ];
}

for (const backend of ["memory", "file", "sqlite"]) {
  for (const tenancy of ["single-org", "multi-tenant"] as const) {
    describe(`${backend} ${tenancy} redaction contract`, () => {
      it.each(["administrator", "tenant"])("retains digests and attributable eraser through verifiable deletion (%s)", async (boundary) => {
        const { store, file, close } = await open(backend, tenancy);
        try {
          const scoped = view(store, tenancy, boundary);
          const record = await store.put(input, { actor });
          const [put] = await store.listOperations({ memoryId: record.id });
          const expected = memoryContentSha256(put!.after!);
          expect(await verifiablyDeleteMemory(scoped, record.id)).toMatchObject({ verified: true, auditContentResidual: false });
          const operations = await store.listOperations({ memoryId: record.id });
          if (backend === "sqlite") { // SQLite holds no key: no record, actor or payload digest is kept, so the eraser is not attributable and the stub is the marker alone
            for (const kind of ["record.put", "record.delete"]) expect(operations.find((op) => op.kind === kind)?.metadata).toEqual({ redacted: true });
          } else {
            expect(operations.find((op) => op.kind === "record.put")?.metadata).toMatchObject(await digestsOf(backend, file, { afterSha256: expected, metadataSha256: memoryContentSha256(actor.metadata) }, true));
            expect(operations.find((op) => op.kind === "record.delete")?.metadata).toMatchObject(await digestsOf(backend, file, { beforeSha256: expected,
              actorAgentIdSha256: memoryContentSha256(actor.agentId), actorUserIdSha256: memoryContentSha256(actor.userId) }, true));
            if (backend === "memory") for (const op of operations) expect(op.metadata, op.kind).toEqual({ redacted: true }); // no data key: no digest of the erased record is kept
          }
          expect(await store.redactMemoryOperations(record.id, { includeLinks: true })).toBe(0);
          expect(await store.listOperations({ memoryId: record.id })).toEqual(operations);
          for (const text of [input.content, actor.agentId, actor.userId, actor.metadata.note]) {
            expect(JSON.stringify(operations)).not.toContain(text);
            if (backend !== "memory") expect((await readFile(file)).includes(Buffer.from(text))).toBe(false);
          }
          if (backend === "file") expect(await new FileMemoryStore(file, { tenancy }).listOperations({ memoryId: record.id })).toEqual(operations);
          if (backend === "sqlite") {
            const reopened = await SqliteMemoryStore.open(file, { tenancy });
            try { expect(await reopened.listOperations({ memoryId: record.id })).toEqual(operations); } finally { reopened.close(); }
          }
        } finally { close(); }
      });

      it.each(["ids", "metadata", "ids-and-metadata"])("carries a head across an erase where the store holds a key, and breaks it where it holds none, with actor %s", async (variant) => {
        const { store, close } = await open(backend, tenancy);
        try {
          if (backend !== "sqlite") return await keyedErase(store, variant, tenancy); // the erase changes the chain of the record's entries: the store's re-anchor carries a head across it
          const chosen = variant === "ids" ? { agentId: actor.agentId, userId: actor.userId } : variant === "metadata" ? { metadata: actor.metadata } : actor;
          const record = await store.put(input, { actor: chosen });
          await store.put({ ...input, content: "unrelated record" }, { actor: chosen });
          const original = await store.listOperations();
          const chain = memoryOperationChain(original);
          expect(await store.redactMemoryOperations(record.id)).toBe(1);
          const redacted = await store.listOperations();
          // no digest is kept, so the chain over the redacted entry differs from the chain over the entry it was: it breaks at that entry (index 0), and the later links with it
          expect(verifyMemoryOperationChain(redacted, chain)).toMatchObject({ ok: false, index: 0 });
          expect(memoryOperationChain(redacted).hashes[0]).not.toBe(chain.hashes[0]);
          expect(await store.redactMemoryOperations(record.id)).toBe(0);
          expect(await store.listOperations()).toEqual(redacted);
          expect(await verifiablyDeleteMemory(view(store, tenancy, "administrator"), record.id)).toMatchObject({ verified: true, auditContentResidual: false });
          const later = await store.listOperations();
          expect(later.filter((op) => op.memoryId === record.id).map((op) => op.metadata)).toEqual([{ redacted: true }, { redacted: true }]);
          expect(verifyMemoryOperationChain(later, chain, { prefix: true })).toMatchObject({ ok: false, index: 0 });
        } finally { close(); }
      });

      it.each(["redact", "administrator", "tenant"])("keeps legacy 8-hex fingerprints and their chain links on re-redaction (%s)", async (via) => {
        const { store, file, close } = await open(backend, tenancy);
        try {
          const connector: MemoryConnector = store;
          const record = await store.put(input, { actor });
          const [put] = await store.listOperations({ memoryId: record.id });
          const legacy = legacyEntries(record.id, put!.createdAt);
          const injected = [...legacy, put!];
          const bundle = await connector.exportSnapshot();
          await connector.restoreSnapshot(createMemorySnapshotBundle({ ...bundle, operations: injected }), { replaceOperations: true, actor: { userId: "fixture-administrator" } });
          const original = await store.listOperations();
          expect(original.slice(0, injected.length).map((op) => op.id)).toEqual(injected.map((op) => op.id));
          const chain = memoryOperationChain(original.slice(0, injected.length));
          const whole = memoryOperationChain(original);
          const receipt = via === "redact" ? undefined : await verifiablyDeleteMemory(view(store, tenancy, via), record.id);
          if (via === "redact") expect(await store.redactMemoryOperations(record.id)).toBeGreaterThan(0);
          const after = await store.listOperations();
          const byId = (id: string) => after.find((op) => op.id === id);
          if (backend === "sqlite") { // SQLite drops the legacy 8-hex fingerprints too: each legacy entry keeps its envelope and the marker alone
            for (const entry of legacy) expect(byId(entry.id)).toEqual({ id: entry.id, kind: entry.kind, createdAt: entry.createdAt, memoryId: record.id, metadata: { redacted: true } });
            for (const text of [input.content, actor.agentId, actor.userId, actor.metadata.note, legacyNote, "1a2b3c4d", "5e6f7a8b", "0a1b2c3d", "4e5f6a7b"]) expect(JSON.stringify(after)).not.toContain(text);
            expect(verifyMemoryOperationChain(after, chain, { prefix: true })).toMatchObject({ ok: false, index: 0 }); // the chain over the entries as they were no longer matches
            expect(await store.redactMemoryOperations(record.id, { includeLinks: via === "administrator" })).toBe(0);
            expect(await store.listOperations()).toEqual(after);
            return;
          }
          expect(byId("legacy-stub")).toEqual({ ...legacy[0], metadata: await digestsOf(backend, file, { afterSha256: "1a2b3c4d" }) });
          expect(byId("legacy-actor")).toEqual({ id: "legacy-actor", kind: "record.delete", createdAt: legacy[1]!.createdAt, memoryId: record.id,
            metadata: await digestsOf(backend, file, { beforeSha256: "5e6f7a8b", actorAgentIdSha256: memoryContentSha256(actor.agentId) }) });
          expect(byId("legacy-noted")).toEqual({ id: "legacy-noted", kind: "record.temporal", createdAt: legacy[2]!.createdAt, memoryId: record.id,
            metadata: await digestsOf(backend, file, { beforeSha256: "0a1b2c3d", afterSha256: "4e5f6a7b", metadataSha256: memoryContentSha256(legacy[2]!.metadata!) }) });
          for (const text of [input.content, actor.agentId, actor.userId, actor.metadata.note, legacyNote]) {
            expect(JSON.stringify(after.slice(0, injected.length))).not.toContain(text);
          }
          // A v2 chain recorded before the second pass still verifies, full and as a prefix.
          const across = async (head: typeof chain) => verifyMemoryOperationChain(after, head, { prefix: true, reanchor: await memoryChainReanchorVerifier(store as InMemoryMemoryStore | FileMemoryStore) });
          const carried = backend === "file" ? { ok: true, reanchor: "keyed" } : { ok: false, reanchor: "unkeyed" }; // a sealed file store's re-anchor carries a head across the erase; an in-memory store has no key
          expect(await across(chain)).toMatchObject(carried);
          // The restore's snapshot entry holds a copy of the record: a plain scrub rewrites that copy in place
          // (in-memory and file stores), so its link changes; an administrator erasure reduces it to digests.
          if (via === "redact") {
            expect(verifyMemoryOperationChain(after, whole, { prefix: true })).toMatchObject({ ok: false });
            expect(await across(whole)).toMatchObject(carried);
          }
          if (via === "administrator") {
            expect(await across(whole)).toMatchObject(carried);
          }
          // Idempotent: nothing left to scrub, and the fingerprints are not rewritten again.
          expect(await store.redactMemoryOperations(record.id, { includeLinks: via === "administrator" })).toBe(0);
          expect(await store.listOperations()).toEqual(after);
          // SQLite's tenant-scoped scrub leaves the restore's snapshot row, a separate obligation outside this case.
          if (receipt !== undefined && !(backend === "sqlite" && via === "tenant")) {
            expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
          }
          if (receipt?.verified === true) {
            for (const text of [input.content, actor.agentId, actor.userId, actor.metadata.note, legacyNote]) {
              expect(JSON.stringify(after)).not.toContain(text);
              if (backend !== "memory") expect((await readFile(file)).includes(Buffer.from(text))).toBe(false);
            }
          }
          if (backend === "file") expect(await new FileMemoryStore(file, { tenancy }).listOperations()).toEqual(after);
          if (backend === "sqlite") {
            const reopened = await SqliteMemoryStore.open(file, { tenancy });
            try { expect(await reopened.listOperations()).toEqual(after); } finally { reopened.close(); }
          }
        } finally { close(); }
      });

      it.each([["stub", false], ["stub beside a copy", true]] as const)("judges an audited legacy 8-hex %s by its content", async (_shape, residual) => {
        const { store, close } = await open(backend, tenancy);
        try {
          const connector: MemoryConnector = store;
          const record = await store.put(input);
          const extra: MemoryOperation = { id: "legacy-injected", kind: "record.temporal", createdAt: "2026-01-01T00:00:00Z", memoryId: record.id,
            metadata: { redacted: true, beforeSha256: "1a2b3c4d" }, ...(residual ? { after: { id: record.id, content: input.content } } : {}) };
          const original = connector.listOperations.bind(connector);
          const spy = vi.spyOn(connector, "listOperations").mockImplementation(async (filter) => [...await original(filter), extra]);
          try {
            expect(await verifiablyDeleteMemory(view(store, tenancy, "administrator"), record.id))
              .toMatchObject({ verified: !residual, auditContentResidual: residual });
          } finally { spy.mockRestore(); }
        } finally { close(); }
      });
    });
  }
}

async function keyedErase(store: InMemoryMemoryStore | FileMemoryStore, variant: string, tenancy: MemoryTenancy): Promise<void> {
  const chosen = variant === "ids" ? { agentId: actor.agentId, userId: actor.userId } : variant === "metadata" ? { metadata: actor.metadata } : actor;
  const keyed = store instanceof FileMemoryStore;
  const record = await store.put(input, { actor: chosen });
  await store.put({ ...input, content: "unrelated record" }, { actor: chosen });
  const original = await store.listOperations();
  const chain = memoryOperationChain(original);
  expect(await store.redactMemoryOperations(record.id)).toBe(1);
  const redacted = await store.listOperations();
  expect(verifyMemoryOperationChain(redacted, chain), "an erase swaps the plain digests, so the entry's link changes").toMatchObject({ ok: false, index: 0 });
  const across = async (operations: readonly MemoryOperation[]) => verifyMemoryOperationChain(operations, chain, { prefix: true, reanchor: await memoryChainReanchorVerifier(store) });
  expect(await across(redacted), "a keyed store carries the head across the erase, an unkeyed one reports it unkeyed").toMatchObject(keyed ? { ok: true, reanchor: "keyed" } : { ok: false, reanchor: "unkeyed" });
  expect(await store.redactMemoryOperations(record.id)).toBe(0);
  expect(await store.listOperations()).toEqual(redacted);
  expect(await verifiablyDeleteMemory(view(store, tenancy, "administrator"), record.id)).toMatchObject({ verified: true, auditContentResidual: false });
  const later = await store.listOperations();
  expect(await across(later)).toMatchObject(keyed ? { ok: true, reanchor: "keyed" } : { ok: false, reanchor: "unkeyed" });
  const changed = later.map((op, i) => i === 0 ? { ...op, metadata: { ...op.metadata, afterSha256: "0".repeat(64) } } : op);
  expect((await across(changed)).ok).toBe(false);
}

it("accepts the legacy 8-hex fingerprint only where earlier releases wrote it", () => {
  const entry = (metadata: Record<string, string | boolean>, extra: Partial<MemoryOperation> = {}): MemoryOperation =>
    ({ id: "legacy", kind: "record.delete", createdAt: "2026-01-01T00:00:00Z", memoryId: "record", metadata, ...extra });
  const stubs = [{ redacted: true, beforeSha256: "1a2b3c4d" }, { redacted: true, afterSha256: "0f1e2d3c" },
    { redacted: true, beforeSha256: "1a2b3c4d", afterSha256: memoryContentSha256("after"), actorUserIdSha256: memoryContentSha256(actor.userId) }];
  for (const metadata of stubs) {
    expect(memoryOperationHasErasureContent(entry(metadata), "record"), JSON.stringify(metadata)).toBe(false);
    expect(redactMemoryOperationContent(entry(metadata)).metadata).toEqual(metadata);
  }
  const rejected = [
    { redacted: true, beforeSha256: "1A2B3C4D" }, { redacted: true, beforeSha256: "1a2b3c4" }, { redacted: true, afterSha256: "1a2b3c4d5" },
    { redacted: true, beforeSha256: "zzzzzzzz" }, { redacted: true, beforeSha256: " 1a2b3c4d" }, { redacted: true, metadataSha256: "1a2b3c4d" },
    { redacted: true, payloadSha256: "1a2b3c4d" }, { redacted: true, actorAgentIdSha256: "1a2b3c4d" }, { redacted: true, actorUserIdSha256: "1a2b3c4d" },
    { beforeSha256: "1a2b3c4d" }, { redacted: true, beforeSha256: "1a2b3c4d", note: legacyNote }
  ];
  for (const metadata of rejected) expect(memoryOperationHasErasureContent(entry(metadata), "record"), JSON.stringify(metadata)).toBe(true);
  // A rejected value is never retained as a digest; a legacy fingerprint beside it is.
  const mixed = { redacted: true, beforeSha256: "1a2b3c4d", metadataSha256: "1a2b3c4d", note: legacyNote };
  expect(redactMemoryOperationContent(entry(mixed)).metadata).toEqual({ redacted: true, beforeSha256: "1a2b3c4d", metadataSha256: memoryContentSha256(mixed) });
  // A legacy stub is never a reason to keep content, raw actors or extensions beside it.
  const stub = { redacted: true, beforeSha256: "1a2b3c4d" };
  for (const extra of [{ after: { content: "legacy copy" } }, { before: { content: "legacy copy" } }, { actorAgentId: actor.agentId }, { actorUserId: actor.userId }]) {
    expect(memoryOperationHasErasureContent(entry(stub, extra), "record"), JSON.stringify(extra)).toBe(true);
  }
  expect(memoryOperationHasErasureContent({ ...entry(stub), extension: { copy: "legacy copy" } } as MemoryOperation, "record")).toBe(true);
  expect(redactMemoryOperationContent(entry(stub, { after: { content: "legacy copy" } })).metadata)
    .toEqual({ redacted: true, beforeSha256: "1a2b3c4d", afterSha256: memoryContentSha256({ content: "legacy copy" }) });
  const withActor = entry(stub, { actorAgentId: actor.agentId });
  const redacted = redactMemoryOperationContent(withActor);
  expect(redacted.metadata).toEqual({ ...stub, actorAgentIdSha256: memoryContentSha256(actor.agentId) });
  expect(redactMemoryOperationContent(redacted)).toEqual(redacted);
  expect(verifyMemoryOperationChain([redacted], memoryOperationChain([withActor]))).toEqual({ ok: true, checked: 1 });
});

it("preserves valid legacy digests when an earlier redaction retained caller metadata", () => {
  const operation = { id: "legacy-redacted", kind: "record.put" as const, createdAt: "2026-01-01T00:00:00Z", memoryId: "record",
    actorAgentId: actor.agentId, metadata: { redacted: true, beforeSha256: memoryContentSha256("before"), afterSha256: memoryContentSha256("after"),
      actorUserIdSha256: memoryContentSha256(actor.userId), note: "legacy private audit note", forgedSha256: "not a digest" } };
  const once = redactMemoryOperationContent(operation);
  expect(once.metadata).toMatchObject({ beforeSha256: operation.metadata.beforeSha256, afterSha256: operation.metadata.afterSha256,
    actorUserIdSha256: operation.metadata.actorUserIdSha256, actorAgentIdSha256: memoryContentSha256(actor.agentId) });
  expect(JSON.stringify(once)).not.toContain(operation.metadata.note);
  expect(JSON.stringify(once)).not.toContain("not a digest");
  expect(redactMemoryOperationContent(once)).toEqual(once);
  expect(verifyMemoryOperationChain([once], memoryOperationChain([operation]))).toEqual({ ok: true, checked: 1 });
});

it("the redaction transform itself is idempotent, including already-redacted delete provenance", () => {
  const operation = { id: "operation", kind: "record.put" as const, createdAt: "2026-01-01T00:00:00Z", memoryId: "record",
    before: { content: "before" }, after: { content: "after" }, actorAgentId: actor.agentId, actorUserId: actor.userId, metadata: actor.metadata };
  const once = redactMemoryOperationContent(operation);
  expect(once.metadata).toMatchObject({ beforeSha256: memoryContentSha256(operation.before), afterSha256: memoryContentSha256(operation.after),
    metadataSha256: memoryContentSha256(actor.metadata), actorAgentIdSha256: memoryContentSha256(actor.agentId), actorUserIdSha256: memoryContentSha256(actor.userId) });
  expect(redactMemoryOperationContent(once)).toEqual(once);
  const deleteEntry = { ...redactMemoryOperationContent({ before: operation.before }), actorUserId: actor.userId };
  const twice = redactMemoryOperationContent(deleteEntry);
  expect(twice.metadata).toMatchObject({ beforeSha256: memoryContentSha256(operation.before), actorUserIdSha256: memoryContentSha256(actor.userId) });
  expect(redactMemoryOperationContent(twice)).toEqual(twice);
});
