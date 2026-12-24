import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DreamChanges, askingStore } from "../dreaming/dream-changes.js";
import { createProvenanceStampingMemoryStore, readMemoryProvenance } from "../memory-provenance.js";
import { FileMemoryStore, type FileMemoryStoreOptions } from "../stores/memory.js";
import { MemoryWriteBlockedError } from "../stores/memory-store-write-gate.js";
import type { MemoryRecord } from "../types.js";
import {
  ingestChunkedDocument,
  ingestMemoryDocument,
  type MemoryIngestOptions,
} from "./pipeline.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

// A document's chunks go to a FileMemoryStore in one write of its file, not one whole-file write per chunk. These tests pin
// that it is one write, that the store ends up exactly as the chunk-by-chunk path leaves it, that a refusal writes nothing,
// and that a store whose `put` is wrapped is never passed by.

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function storeFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ingest-one-write-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

/** Clear text, so the tests can read the document the store wrote. */
const CLEAR: FileMemoryStoreOptions = { encryption: false };

/** How many times this instance wrote its file. */
const writes = (store: FileMemoryStore): number =>
  (store as unknown as { publications: number }).publications;

/** The same store with a `put` of its own that calls the store's: what a wrapper hands the ingest. It takes the chunk-by-chunk path. */
function chunkByChunk(store: FileMemoryStore): FileMemoryStore {
  Object.defineProperty(store, "put", {
    value: (
      record: Parameters<FileMemoryStore["put"]>[0],
      opts?: Parameters<FileMemoryStore["put"]>[1],
    ) => FileMemoryStore.prototype.put.call(store, record, opts),
  });
  return store;
}

const binding = { scope: "workspace" as const, workspaceId: "acme" };
const provenance = { sourceUri: "file:///handbook.md", channel: "upload", actor: "user:ana" };
const WORDS =
  "vendor invoice ledger account balance payment order region quarter revenue forecast policy contract renewal clause supplier shipment warehouse audit review approval budget milestone deadline".split(
    " ",
  );

/** A document of `paragraphs` paragraphs, each about 70 words: several chunks. */
function handbook(id: string, paragraphs: number, salt = 0): MemoryDocument {
  const text = Array.from(
    { length: paragraphs },
    (_, index) =>
      Array.from(
        { length: 70 },
        (_, word) => WORDS[(index * 7 + word * 3 + salt) % WORDS.length],
      ).join(" ") + ` section ${index + 1}.`,
  ).join("\n\n");
  return { id, text, binding, provenance };
}

/** The document as written, with record ids numbered by their place in `ids` and every other id and time masked. */
function masked(value: unknown, ids: readonly string[]): unknown {
  let text = JSON.stringify(value);
  ids.forEach((id, index) => {
    text = text.split(id).join(`<record ${index}>`);
  });
  text = text.replace(
    /[a-z]+_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
    "<id>",
  );
  text = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>");
  return JSON.parse(text);
}

async function documentOf(
  file: string,
): Promise<{ records: MemoryRecord[]; operations: { kind: string }[]; erased?: unknown[] }> {
  return JSON.parse(await readFile(file, "utf8"));
}

async function ingestBoth(
  document: MemoryDocument,
  options: Partial<FileMemoryStoreOptions> = {},
  ingest: Partial<MemoryIngestOptions> = {},
) {
  const batchFile = await storeFile(),
    oneByOneFile = await storeFile();
  const batch = new FileMemoryStore(batchFile, { ...CLEAR, ...options });
  const oneByOne = chunkByChunk(new FileMemoryStore(oneByOneFile, { ...CLEAR, ...options }));
  const batchReceipt = await ingestMemoryDocument(document, { ...ingest, store: batch });
  const oneByOneReceipt = await ingestMemoryDocument(document, { ...ingest, store: oneByOne });
  return { batch, oneByOne, batchFile, oneByOneFile, batchReceipt, oneByOneReceipt };
}

describe("a document's chunks go to a FileMemoryStore in one write", () => {
  it("writes the file once, and leaves the records, receipt and operation log the chunk-by-chunk path leaves", async () => {
    const run = await ingestBoth(handbook("handbook", 12));
    expect(run.batchReceipt.chunkCount).toBeGreaterThan(3);
    expect(writes(run.batch)).toBe(1);
    expect(writes(run.oneByOne)).toBe(run.oneByOneReceipt.chunkCount);

    expect(masked(run.batchReceipt, run.batchReceipt.recordIds)).toEqual(
      masked(run.oneByOneReceipt, run.oneByOneReceipt.recordIds),
    );
    const batchDocument = await documentOf(run.batchFile),
      oneByOneDocument = await documentOf(run.oneByOneFile);
    expect(masked(batchDocument, run.batchReceipt.recordIds)).toEqual(
      masked(oneByOneDocument, run.oneByOneReceipt.recordIds),
    );
    expect(batchDocument.operations.map((entry) => entry.kind)).toEqual(
      run.batchReceipt.recordIds.map(() => "record.put"),
    );

    // Read back by a new instance, in the order the store gives.
    const listed = await new FileMemoryStore(run.batchFile, CLEAR).list("workspace", {
      identity: binding,
    });
    expect(listed.map((record) => record.id)).toEqual(run.batchReceipt.recordIds);
    expect(listed.map((record) => record.content)).toEqual(
      (
        await new FileMemoryStore(run.oneByOneFile, CLEAR).list("workspace", { identity: binding })
      ).map((record) => record.content),
    );
  });

  it("takes the store's own steps for each record: its write screen masks, and the receipt reports it per chunk", async () => {
    const document = handbook("contacts", 6);
    const email = "dana.reyes@example.com";
    const text = document.text.replace("section 4.", `section 4. Escalations go to ${email}.`);
    const run = await ingestBoth({ ...document, text }, {}, { writeGate: false }); // the store's default screen masks personal data
    expect(writes(run.batch)).toBe(1);
    expect(JSON.stringify(await documentOf(run.batchFile))).not.toContain(email);
    expect(run.batchReceipt.masked).toEqual(run.oneByOneReceipt.masked);
    expect(run.batchReceipt.masked).toBeDefined();
  });

  it("stamps the same ingest sequence, and merges a duplicate among the batch's own records, as one put at a time does", async () => {
    const same =
      "Payments to the vendor are approved by the finance lead before the end of the quarter.";
    const texts = [same, "The warehouse audit is due every March.", same];
    const document: MemoryDocument = { id: "dupes", text: texts.join("\n"), binding, provenance };
    let offset = 0;
    const chunks: MemoryChunk[] = texts.map((text, index) => {
      const start = offset;
      offset += text.length + 1;
      return {
        id: `dupes#${index}`,
        documentId: "dupes",
        index,
        total: texts.length,
        text,
        headingPath: [],
        charStart: start,
        charEnd: start + text.length,
        tokenEstimate: Math.ceil(text.length / 4),
        contentHash: `dupes-${index}`,
        binding,
        provenance,
        tags: [],
        format: "prose",
        boundary: "prose",
        rendered: false,
      };
    });
    const run = async (store: FileMemoryStore) => {
      const receipt = await ingestChunkedDocument(
        document,
        chunks,
        { store },
        { format: "prose", formatEvidence: "declared", formatReason: "test" },
      );
      return { receipt, records: await store.list("workspace", { identity: binding }) };
    };
    const options = { ...CLEAR, deduplicateOnPut: true, ingestSeq: true } as FileMemoryStoreOptions;
    const batch = new FileMemoryStore(await storeFile(), options);
    const oneByOne = chunkByChunk(new FileMemoryStore(await storeFile(), options));
    const batchRun = await run(batch),
      oneByOneRun = await run(oneByOne);
    expect(writes(batch)).toBe(1);
    expect(batchRun.receipt.recordIds).toHaveLength(3);
    expect(batchRun.receipt.recordIds[2]).toBe(batchRun.receipt.recordIds[0]); // the third chunk merged into the first
    expect(masked(batchRun, batchRun.receipt.recordIds)).toEqual(
      masked(oneByOneRun, oneByOneRun.receipt.recordIds),
    );
    expect(
      batchRun.records.map((record) => (record.metadata as { ingestSeq?: number }).ingestSeq),
    ).toEqual([1, 2]);
  });

  it("a record the store's write screen refuses writes none of the document: the file is byte for byte as it was", async () => {
    const file = await storeFile();
    const refusing = {
      screen: (candidate: { content: { text?: string } }) => {
        const refused = candidate.content.text?.includes("REFUSE-ME") === true;
        const finding = {
          detector: "test",
          class: "secret",
          redactedPreview: "(test)",
          field: "text",
          message: "refused",
        };
        return {
          blocked: refused,
          blockedBy: refused ? [finding] : [],
          findings: refused ? [finding] : [],
          content: candidate.content,
          guardMetadata: {},
        };
      },
    };
    const first = new FileMemoryStore(file, { ...CLEAR, writeGate: false });
    const kept = await ingestMemoryDocument(handbook("handbook", 4), { store: first });
    const before = await readFile(file);

    const store = new FileMemoryStore(file, { ...CLEAR, writeGate: refusing as never });
    const document = handbook("handbook", 8, 3);
    const text = document.text.replace("section 5.", "section 5. REFUSE-ME");
    await expect(
      ingestMemoryDocument({ ...document, text }, { store, writeGate: false }),
    ).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(writes(store)).toBe(0);
    expect((await readFile(file)).equals(before)).toBe(true); // no record, no erase entry, no tombstone
    expect(
      (await new FileMemoryStore(file, CLEAR).list("workspace", { identity: binding })).map(
        (record) => record.id,
      ),
    ).toEqual(kept.recordIds);
  });

  it("a re-ingest writes the new generation in one write, then erases the previous one", async () => {
    const file = await storeFile();
    const store = new FileMemoryStore(file, CLEAR);
    const first = await ingestMemoryDocument(handbook("handbook", 5), { store });
    const writesBefore = writes(store);
    const second = await ingestMemoryDocument(handbook("handbook", 7, 5), { store });
    // One write for the new chunks; the erase of each old chunk (a delete and a log redaction) is unchanged.
    expect(writes(store) - writesBefore).toBe(1 + 2 * first.recordIds.length);
    const listed = await new FileMemoryStore(file, CLEAR).list("workspace", { identity: binding });
    expect(listed.map((record) => record.id)).toEqual(second.recordIds);
  });

  it("keeps a write another instance of the same file made meanwhile", async () => {
    const file = await storeFile();
    const one = new FileMemoryStore(file, CLEAR),
      other = new FileMemoryStore(file, CLEAR);
    await one.list();
    await other.list(); // both have read the (empty) file
    const a = await ingestMemoryDocument(handbook("alpha", 5), { store: one });
    const b = await ingestMemoryDocument(handbook("beta", 5, 9), { store: other });
    expect(writes(one)).toBe(1);
    expect(writes(other)).toBe(1);
    const ids = (
      await new FileMemoryStore(file, CLEAR).list("workspace", { identity: binding })
    ).map((record) => record.id);
    expect(ids.sort()).toEqual([...a.recordIds, ...b.recordIds].sort());
  });

  it("writes one record at a time for a one-chunk document, the atomicRecords opt-in, and a store with an automatic-record limit", async () => {
    const one = new FileMemoryStore(await storeFile(), CLEAR);
    const single = await ingestMemoryDocument(
      { id: "note", text: "The warehouse audit is due every March.", binding, provenance },
      { store: one },
    );
    expect(single.chunkCount).toBe(1);
    expect(writes(one)).toBe(1);

    const atomic = new FileMemoryStore(await storeFile(), CLEAR);
    const statements = await ingestMemoryDocument(handbook("handbook", 4), {
      store: atomic,
      atomicRecords: true,
    });
    expect(writes(atomic)).toBe(statements.recordIds.length);

    const limited = new FileMemoryStore(await storeFile(), {
      ...CLEAR,
      automaticRecordLimit: 50,
    } as FileMemoryStoreOptions);
    const receipt = await ingestMemoryDocument(handbook("handbook", 6), { store: limited });
    expect(receipt.chunkCount).toBeGreaterThan(1);
    expect(writes(limited)).toBe(receipt.chunkCount);
  });
});

describe("a wrapped put is never passed by", () => {
  it("the provenance-stamping wrapper stamps every chunk, through its own put", async () => {
    const inner = new FileMemoryStore(await storeFile(), CLEAR);
    const receipt = await ingestMemoryDocument(handbook("handbook", 8), {
      store: createProvenanceStampingMemoryStore(inner, { source: "tool" }),
    });
    expect(receipt.chunkCount).toBeGreaterThan(1);
    expect(writes(inner)).toBe(receipt.chunkCount);
    const records = await inner.list("workspace", { identity: binding });
    expect(records).toHaveLength(receipt.chunkCount);
    expect(records.every((record) => readMemoryProvenance(record)?.source === "tool")).toBe(true);
  });

  it("a dream's view of the store notes every chunk it adds, through its own put", async () => {
    const inner = new FileMemoryStore(await storeFile(), CLEAR);
    const dream = new DreamChanges(
      {
        dreamId: "dream-1",
        startedAt: new Date().toISOString(),
        maxCostUsd: 0,
        maxTokens: 0,
        recordCount: 0,
        tokenEstimate: 0,
        priorStateSha256: "",
        priorErasedRecordIds: [],
      },
      [],
      (record) => createHash("sha256").update(JSON.stringify(record)).digest("hex"),
    );
    const receipt = await ingestMemoryDocument(handbook("handbook", 8), {
      store: askingStore(inner, dream),
    });
    expect(receipt.chunkCount).toBeGreaterThan(1);
    expect(writes(inner)).toBe(receipt.chunkCount);
    expect([...dream.changes().keys()].sort()).toEqual([...receipt.recordIds].sort());
    expect([...dream.changes().values()].every((change) => change.kind === "add")).toBe(true);
  });
});
