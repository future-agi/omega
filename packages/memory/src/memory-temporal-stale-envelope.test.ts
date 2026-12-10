import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as stores from "./stores/memory.js";
import { writeFileExclusively } from "./memory-file-lock.js";
import { createBitemporalEnvelope, planSupersession, readBitemporalEnvelope, withBitemporalEnvelope, type BitemporalEnvelope } from "./temporal/index.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const first = createBitemporalEnvelope({ validFrom: "2020-01-01T00:00:00Z", recordedAt: "2020-01-02T00:00:00Z", coverage: "asserted" });
const next = createBitemporalEnvelope({ validFrom: "2020-03-01T00:00:00Z", recordedAt: "2020-03-05T00:00:00Z", coverage: "asserted" });
const query = { text: "approval policy", scopes: ["workspace" as const], workspaceId: "fixture", limit: 10 };
const options = { embedder: { embed: () => [1, 0] }, selector: null, lexical: true };
type Store = stores.InMemoryMemoryStore | stores.FileMemoryStore;
type Kind = "memory" | "file";

async function world(kind: Kind, close = true) {
  const dir = await mkdtemp(join(tmpdir(), "p8-temporal-"));
  dirs.push(dir);
  const file = join(dir, "memory.json");
  const store: Store = kind === "memory" ? new stores.InMemoryMemoryStore(options) : new stores.FileMemoryStore(file, options);
  const put = (content: string, envelope: BitemporalEnvelope) => store.put({
    scope: "workspace", workspaceId: "fixture", content, tags: [], importance: 0.8,
    metadata: withBitemporalEnvelope({ fixture: true }, envelope)
  });
  const old = await put("approval policy A", first);
  const fresh = await put("approval policy B", next);
  const plan = planSupersession({ id: old.id, envelope: first, authority: "human" }, { id: fresh.id, envelope: next, authority: "human" });
  await store.search(query);
  if (close) {
    await store.applyTemporalEnvelope(old.id, plan.heldEnvelope);
    await store.applyTemporalEnvelope(fresh.id, plan.incomingEnvelope);
  }
  return { store, file, old, fresh, plan, kind };
}
type World = Awaited<ReturnType<typeof world>>;
async function state(w: World) {
  const records = await w.store.list();
  const operations = await w.store.listOperations();
  const disk = w.kind === "file" ? { bytes: await readFile(w.file, "utf8"), inode: (await stat(w.file)).ino, mtime: (await stat(w.file)).mtimeMs } : undefined;
  return { records, operations, disk };
}
async function held(w: World) {
  const record = (await w.store.list()).find((r) => r.id === w.old.id);
  expect(record).toBeDefined();
  return record!;
}
async function recall(w: World) {
  const readers: Store[] = [w.store];
  if (w.kind === "file") readers.push(new stores.FileMemoryStore(w.file, options));
  for (const reader of readers) {
    expect((await reader.search(query)).map((h) => h.record.id)).toEqual([w.fresh.id]);
    for (const asOf of [
      { validTime: "2020-02-01T00:00:00Z", transactionTime: "2020-02-01T00:00:00Z" },
      { validTime: "2020-03-03T00:00:00Z", transactionTime: "2020-03-03T00:00:00Z" }
    ]) expect((await reader.search({ ...query, asOf })).map((h) => h.record.id)).toEqual([w.old.id]);
    expect((await reader.search({ ...query, asOf: { validTime: "2020-03-03T00:00:00Z", transactionTime: "2020-04-01T00:00:00Z" } })).map((h) => h.record.id)).toEqual([w.fresh.id]);
  }
}
function errorDetails(error: unknown, w: World, incoming: BitemporalEnvelope, reason: string) {
  expect(error).toBeInstanceOf(stores.TemporalEnvelopeStaleError);
  expect(error).toMatchObject({
    name: "TemporalEnvelopeStaleError", code: "MTEMP_STALE_ENVELOPE", recordId: w.old.id,
    heldTransactionTime: w.plan.heldEnvelope.invalidatedAt,
    incomingTransactionTime: incoming.invalidatedAt ?? incoming.recordedAt, reason
  });
  expect((error as Error).message).toContain(w.old.id);
  expect((error as Error).message).toContain(w.plan.heldEnvelope.invalidatedAt);
  expect((error as Error).message).toContain(incoming.invalidatedAt ?? incoming.recordedAt);
}

const closureKinds = ["retraction", "bounded-retraction", "stated-end", "stated-end-retraction", "future-stated-end", "delayed-bound"] as const;
type ClosureKind = typeof closureKinds[number];
async function closureWorld(kind: Kind, closure: ClosureKind) {
  const w = await world(kind, false);
  const retracted = closure === "retraction" || closure === "bounded-retraction";
  const delayed = closure === "delayed-bound";
  const original = createBitemporalEnvelope({
    ...first, coverage: "asserted",
    ...(closure === "retraction" ? {} : { validTo: "2020-03-01T00:00:00Z" }),
    ...(retracted || delayed ? { invalidatedAt: "2020-03-05T00:00:00Z" } : {}),
    ...(delayed ? { supersededBy: w.fresh.id } : {})
  });
  const incoming = createBitemporalEnvelope({
    ...original, coverage: "asserted",
    invalidatedAt: closure === "future-stated-end" ? "2099-01-01T00:00:00Z" : delayed ? "2020-04-05T00:00:00Z" : "2020-03-05T00:00:00Z",
    ...(closure === "stated-end-retraction" ? {} : { supersededBy: w.fresh.id })
  });
  await w.store.applyTemporalEnvelope(w.old.id, original);
  // R -> S disables retraction even for valid time before a retained validTo. The other rows
  // hide a previously known validTo until a later transaction instant, without widening validTo.
  const closedAsOf = {
    validTime: retracted ? "2020-02-01T00:00:00Z" : "2020-03-03T00:00:00Z",
    transactionTime: retracted || delayed ? "2020-04-01T00:00:00Z" : "2020-03-03T00:00:00Z"
  };
  return {
    ...w, original, incoming, closedAsOf,
    closedIds: delayed ? [w.fresh.id] : [],
    reopenedIds: delayed ? [w.old.id, w.fresh.id] : [w.old.id],
    overriddenCurrentIds: closure === "retraction" || closure === "future-stated-end" ? [w.old.id, w.fresh.id] : [w.fresh.id]
  };
}
type ClosureWorld = Awaited<ReturnType<typeof closureWorld>>;
async function closedRecall(w: ClosureWorld) {
  const readers: Store[] = [w.store];
  if (w.kind === "file") readers.push(new stores.FileMemoryStore(w.file, options));
  for (const reader of readers) {
    expect(readBitemporalEnvelope((await reader.list()).find((r) => r.id === w.old.id)?.metadata)).toEqual(w.original);
    expect((await reader.search(query)).map((h) => h.record.id)).toEqual([w.fresh.id]);
    expect((await reader.search({ ...query, asOf: { validTime: "2020-02-01T00:00:00Z", transactionTime: "2020-02-01T00:00:00Z" } })).map((h) => h.record.id)).toEqual([w.old.id]);
    expect((await reader.search({ ...query, asOf: w.closedAsOf })).map((h) => h.record.id).sort()).toEqual([...w.closedIds].sort());
  }
}

for (const kind of ["memory", "file"] as const) describe(`P8 monotonic temporal envelopes: ${kind}`, () => {
  it("in-order application preserves identity and content and appends exactly one operation", async () => {
    const w = await world(kind, false);
    const count = (await w.store.listOperations()).length;
    const result = await w.store.applyTemporalEnvelope(w.old.id, w.plan.heldEnvelope);
    expect(result).toMatchObject({ id: w.old.id, content: w.old.content, createdAt: w.old.createdAt, scope: w.old.scope, workspaceId: w.old.workspaceId, tags: w.old.tags, importance: w.old.importance });
    expect(result?.metadata?.["fixture"]).toBe(true);
    expect(readBitemporalEnvelope(result?.metadata)).toEqual(w.plan.heldEnvelope);
    expect((await w.store.listOperations()).length).toBe(count + 1);
    await w.store.applyTemporalEnvelope(w.fresh.id, w.plan.incomingEnvelope);
    await recall(w);
  });

  it("a delayed original resolves to the held record without touching records, log, file or warm recall", async () => {
    const w = await world(kind);
    await recall(w);
    const before = await state(w);
    const current = await held(w);
    expect(await w.store.applyTemporalEnvelope(w.old.id, first)).toBe(current);
    expect(await state(w)).toEqual(before);
    await recall(w);
  });

  it("an older transaction loses even when neither envelope is superseded", async () => {
    const w = await world(kind, false);
    const newer = createBitemporalEnvelope({ ...first, coverage: "asserted", recordedAt: "2020-02-02T00:00:00Z" });
    await w.store.applyTemporalEnvelope(w.old.id, newer);
    const current = await held(w);
    const before = await state(w);
    expect(await w.store.applyTemporalEnvelope(w.old.id, first)).toBe(current);
    expect(await state(w)).toEqual(before);
  });

  it("compares transaction timestamps as instants rather than ISO spellings", async () => {
    const w = await world(kind, false);
    const equalInstant = createBitemporalEnvelope({ ...first, coverage: "asserted", recordedAt: "2020-01-01T19:00:00-05:00", openDecisionId: "decision-a" });
    const result = await w.store.applyTemporalEnvelope(w.old.id, equalInstant, { onStale: "reject" });
    expect(readBitemporalEnvelope(result?.metadata)).toEqual(equalInstant);
  });

  for (const change of ["validTo", "invalidatedAt", "supersededBy"] as const) it(`an equal or newer transaction cannot reopen ${change}`, async () => {
    const w = await world(kind);
    const incoming = createBitemporalEnvelope({
      ...w.plan.heldEnvelope,
      coverage: "asserted",
      ...(change === "validTo" ? { validTo: "2020-04-01T00:00:00Z" } : {}),
      ...(change === "invalidatedAt" ? { invalidatedAt: "2020-04-05T00:00:00Z" } : {}),
      ...(change === "supersededBy" ? { supersededBy: "different-successor" } : {})
    });
    const before = await state(w);
    const current = await held(w);
    expect(await w.store.applyTemporalEnvelope(w.old.id, incoming)).toBe(current);
    expect(await state(w)).toEqual(before);
    await recall(w);
  });

  for (const closure of closureKinds) {
    for (const onStale of ["ignore", "reject"] as const) it(`preserves semantic closure: ${closure}, ${onStale}`, async () => {
      const w = await closureWorld(kind, closure);
      await closedRecall(w); // Warm retrieval before attempting the semantic reopening.
      const current = await held(w);
      const before = await state(w);
      if (onStale === "ignore") {
        // No option: bind the resolving default, not just the explicit ignore spelling.
        expect(await w.store.applyTemporalEnvelope(w.old.id, w.incoming)).toBe(current);
      } else {
        const error: unknown = await w.store.applyTemporalEnvelope(w.old.id, w.incoming, { onStale }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(stores.TemporalEnvelopeStaleError);
        expect(error).toMatchObject({
          name: "TemporalEnvelopeStaleError", code: "MTEMP_STALE_ENVELOPE", recordId: w.old.id,
          heldTransactionTime: w.original.invalidatedAt ?? w.original.recordedAt,
          incomingTransactionTime: w.incoming.invalidatedAt, reason: "reopens-closed-interval"
        });
      }
      expect(await state(w)).toEqual(before);
      await closedRecall(w); // The actual file snapshot, not audit reconstruction, survives restart.
    });

    it(`an exact override may reopen semantic closure and survive restart: ${closure}`, async () => {
      const w = await closureWorld(kind, closure);
      await closedRecall(w);
      const count = (await w.store.listOperations()).length;
      const result = await w.store.applyTemporalEnvelope(w.old.id, w.incoming, {
        expectedCurrentEnvelope: { ...w.original }, onStale: "reject"
      });
      expect(readBitemporalEnvelope(result?.metadata)).toEqual(w.incoming);
      expect(result).toMatchObject({ id: w.old.id, content: w.old.content, createdAt: w.old.createdAt });
      const operations = await w.store.listOperations();
      expect(operations.length).toBe(count + 1);
      expect(operations.find((op) => op.kind === "record.temporal" && op.memoryId === w.old.id && op.metadata?.["temporalEnvelopePrecondition"] != null)?.metadata?.["temporalEnvelopePrecondition"]).toEqual({ protocol: "omega-temporal-precondition/v1", expected: w.original });
      const readers: Store[] = [w.store];
      if (kind === "file") readers.push(new stores.FileMemoryStore(w.file, options));
      for (const reader of readers) {
        expect(readBitemporalEnvelope((await reader.list()).find((r) => r.id === w.old.id)?.metadata)).toEqual(w.incoming);
        expect((await reader.search(query)).map((h) => h.record.id).sort()).toEqual([...w.overriddenCurrentIds].sort());
        expect((await reader.search({ ...query, asOf: w.closedAsOf })).map((h) => h.record.id).sort()).toEqual([...w.reopenedIds].sort());
      }
    });
  }

  it("R -> S requires the full expected envelope, not only matching transaction times", async () => {
    const w = await closureWorld(kind, "retraction");
    const before = await state(w);
    const expectedCurrentEnvelope = createBitemporalEnvelope({ ...w.original, coverage: "observed" });
    const error: unknown = await w.store.applyTemporalEnvelope(w.old.id, w.incoming, { expectedCurrentEnvelope }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(stores.TemporalEnvelopeStaleError);
    expect(error).toMatchObject({ code: "MTEMP_STALE_ENVELOPE", reason: "precondition-mismatch", recordId: w.old.id });
    expect(await state(w)).toEqual(before);
    await closedRecall(w);
  });

  for (const offsetSpelling of [false, true]) it(`stated-end succession keeps its original knowledge instant: offset=${offsetSpelling}`, async () => {
    const w = await world(kind, false);
    const stated = createBitemporalEnvelope({ ...first, coverage: "asserted", validTo: "2020-03-01T00:00:00Z" });
    await w.store.applyTemporalEnvelope(w.old.id, stated);
    const plan = planSupersession({ id: w.old.id, envelope: stated, authority: "human" }, { id: w.fresh.id, envelope: next, authority: "human" });
    const incoming = createBitemporalEnvelope({
      ...plan.heldEnvelope, coverage: "asserted",
      invalidatedAt: offsetSpelling ? "2020-01-01T19:00:00-05:00" : first.recordedAt
    });
    const count = (await w.store.listOperations()).length;
    const result = await w.store.applyTemporalEnvelope(w.old.id, incoming, { onStale: "reject" });
    expect(readBitemporalEnvelope(result?.metadata)).toEqual(incoming);
    expect((await w.store.listOperations()).length).toBe(count + 1);
    const readers: Store[] = [w.store];
    if (kind === "file") readers.push(new stores.FileMemoryStore(w.file, options));
    for (const reader of readers) {
      expect(readBitemporalEnvelope((await reader.list()).find((r) => r.id === w.old.id)?.metadata)).toEqual(incoming);
      expect((await reader.search(query)).map((h) => h.record.id)).toEqual([w.fresh.id]);
      expect((await reader.search({ ...query, asOf: { validTime: "2020-02-01T00:00:00Z", transactionTime: "2020-02-01T00:00:00Z" } })).map((h) => h.record.id)).toEqual([w.old.id]);
      expect(await reader.search({ ...query, asOf: { validTime: "2020-03-03T00:00:00Z", transactionTime: "2020-03-03T00:00:00Z" } })).toEqual([]);
    }
  });

  it("strict stale rejection names the id and both times without any mutation", async () => {
    const w = await world(kind);
    const before = await state(w);
    const error: unknown = await w.store.applyTemporalEnvelope(w.old.id, first, { onStale: "reject" }).catch((e: unknown) => e);
    errorDetails(error, w, first, "older-transaction");
    expect(await state(w)).toEqual(before);
    await recall(w);
  });

  it("a matching full-envelope override applies even in strict mode and survives restart", async () => {
    const w = await world(kind);
    const { coverage, ...rest } = w.plan.heldEnvelope;
    const expectedCurrentEnvelope = { coverage, ...rest };
    const count = (await w.store.listOperations()).length;
    const result = await w.store.applyTemporalEnvelope(w.old.id, first, { expectedCurrentEnvelope, onStale: "reject" });
    expect(readBitemporalEnvelope(result?.metadata)).toEqual(first);
    expect(result?.content).toBe(w.old.content);
    const operations = await w.store.listOperations();
    expect(operations.length).toBe(count + 1);
    expect(operations.find((op) => op.kind === "record.temporal" && op.memoryId === w.old.id && op.metadata?.["temporalEnvelopePrecondition"] != null)?.metadata?.["temporalEnvelopePrecondition"]).toEqual({ protocol: "omega-temporal-precondition/v1", expected: w.plan.heldEnvelope });
    const reader = kind === "file" ? new stores.FileMemoryStore(w.file, options) : w.store;
    expect(readBitemporalEnvelope((await reader.list()).find((r) => r.id === w.old.id)?.metadata)).toEqual(first);
    expect((await reader.search(query)).map((h) => h.record.id).sort()).toEqual([w.old.id, w.fresh.id].sort());
  });

  for (const onStale of ["ignore", "reject"] as const) it(`a mismatched precondition always rejects: ${onStale}`, async () => {
    const w = await world(kind);
    const incoming = createBitemporalEnvelope({ ...w.plan.heldEnvelope, coverage: "asserted", openDecisionId: "decision-a" });
    const before = await state(w);
    const error: unknown = await w.store.applyTemporalEnvelope(w.old.id, incoming, { expectedCurrentEnvelope: first, onStale }).catch((e: unknown) => e);
    errorDetails(error, w, incoming, "precondition-mismatch");
    expect(await state(w)).toEqual(before);
  });

  it("a precondition with matching times but different fields is not a match", async () => {
    const w = await world(kind);
    const expectedCurrentEnvelope = createBitemporalEnvelope({ ...w.plan.heldEnvelope, coverage: "observed" });
    const before = await state(w);
    const error: unknown = await w.store.applyTemporalEnvelope(w.old.id, first, { expectedCurrentEnvelope }).catch((e: unknown) => e);
    errorDetails(error, w, first, "precondition-mismatch");
    expect(await state(w)).toEqual(before);
  });

  it("an inherited precondition cannot authorize reopening", async () => {
    const w = await world(kind);
    const inherited = Object.create({ expectedCurrentEnvelope: w.plan.heldEnvelope }) as stores.TemporalEnvelopeApplyOptions;
    const before = await state(w);
    expect(await w.store.applyTemporalEnvelope(w.old.id, first, inherited)).toBe(await held(w));
    expect(await state(w)).toEqual(before);
  });

  it("actor metadata cannot forge an override proof", async () => {
    const w = await world(kind, false);
    await w.store.applyTemporalEnvelope(w.old.id, w.plan.heldEnvelope, {
      actor: { metadata: { fixture: true, temporalEnvelopePrecondition: { protocol: "omega-temporal-precondition/v1", expected: first as unknown as import("./types.js").JsonValue } } }
    });
    const operation = (await w.store.listOperations()).find((op) => op.kind === "record.temporal" && op.memoryId === w.old.id);
    expect(operation?.metadata).toMatchObject({ fixture: true, temporalEnvelopePrecondition: null });
  });

  it("an absent-envelope precondition is explicit and does not match an existing envelope", async () => {
    const w = await world(kind, false);
    const untimed = await w.store.put({ scope: "workspace", workspaceId: "fixture", content: "untimed policy", tags: [], importance: 0.5 });
    expect(readBitemporalEnvelope((await w.store.applyTemporalEnvelope(untimed.id, first, { expectedCurrentEnvelope: null }))?.metadata)).toEqual(first);
    await expect(w.store.applyTemporalEnvelope(w.old.id, first, { expectedCurrentEnvelope: null })).rejects.toBeInstanceOf(stores.TemporalEnvelopeStaleError);
  });

  it("unknown records stay unknown and invalid envelopes still reject", async () => {
    const w = await world(kind);
    expect(await w.store.applyTemporalEnvelope("missing-record", first)).toBeUndefined();
    const before = await state(w);
    const malformed = { ...first, protocol: "bad-protocol" } as unknown as BitemporalEnvelope;
    await expect(w.store.applyTemporalEnvelope(w.old.id, malformed)).rejects.toMatchObject({ code: "MTEMP_INVALID_ENVELOPE" });
    expect(await state(w)).toEqual(before);
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("P8 temporal locked writes", () => {
  for (const override of [false, true]) it(`checks the held envelope after acquiring the file lock; override=${override}`, async () => {
    const w = await world("file", false);
    const originalBytes = await readFile(w.file, "utf8");
    await w.store.applyTemporalEnvelope(w.old.id, w.plan.heldEnvelope);
    await w.store.applyTemporalEnvelope(w.fresh.id, w.plan.incomingEnvelope);
    const closedBytes = await readFile(w.file, "utf8");
    await writeFile(w.file, originalBytes);
    const staleReader = new stores.FileMemoryStore(w.file, options);
    await staleReader.list();
    const entered = deferred(), release = deferred(), waiting = deferred();
    const writer = writeFileExclusively(w.file, async () => {
      entered.resolve();
      await release.promise;
      return closedBytes;
    });
    await entered.promise;
    const internal = staleReader as unknown as { flush: (apply: () => void, opts?: stores.FileMemoryStoreWriteOptions) => Promise<void> };
    const flush = internal.flush.bind(staleReader);
    internal.flush = (apply, opts) => { waiting.resolve(); return flush(apply, opts); };
    const result = staleReader.applyTemporalEnvelope(w.old.id, first, override ? { expectedCurrentEnvelope: first } : {}).then(
      (record) => ({ record, error: undefined }), (error: unknown) => ({ record: undefined, error })
    );
    try {
      await waiting.promise; // The stale reader has loaded the old bytes but cannot take the lock yet.
    } finally {
      release.resolve();
    }
    await writer;
    const outcome = await result;
    if (override) errorDetails(outcome.error, w, first, "precondition-mismatch");
    else expect(readBitemporalEnvelope(outcome.record?.metadata)).toEqual(w.plan.heldEnvelope);
    expect(await readFile(w.file, "utf8")).toBe(closedBytes);
    await recall({ ...w, store: staleReader });
  });
});
