import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ingestChunkedDocument,
  ingestDocumentIdOf,
  sameTenancy,
  type IngestFormatFacts,
  type MemoryIngestOptions,
  type MemoryIngestStore
} from "./pipeline.js";
import {
  DEFAULT_MEMORY_GIST_RESCUE,
  memoryGistScoreOf,
  memoryGistTextOf,
  promoteGistRescueRanking
} from "../memory-gist.js";
import type { JsonObject, MemoryRecord } from "../types.js";
import type { MemoryChunk, MemoryDocument, MemoryDocumentBinding } from "./types.js";

// Proposed structural option: imports above all exist on the frozen BASE.
// These are synthetic plumbing tests, not model-quality or candidate-discovery evidence.
interface ContextInput {
  readonly documentId: string;
  readonly sourceUri: string;
  readonly targetChunkId: string;
  readonly binding: MemoryDocumentBinding;
  readonly chunks: readonly {
    readonly chunkId: string;
    readonly originalContentHash: string;
    readonly text: string;
  }[];
}
interface Proposal {
  narrative: string;
  keys: string[];
  supports: { chunkId: string; start: number; end: number }[];
}
type ContextCallback = (input: ContextInput) => unknown;
type ContextOptions = MemoryIngestOptions & { readonly contextSidecar?: ContextCallback };
type Gate = Extract<NonNullable<MemoryIngestOptions["writeGate"]>, { screen: unknown }>;

const facts: IngestFormatFacts = {
  format: "prose",
  formatEvidence: "declared",
  formatReason: "synthetic prechunked conversation"
};
const binding: MemoryDocumentBinding = {
  scope: "workspace",
  workspaceId: "synthetic-workspace",
  ownerId: "synthetic-owner",
  orgId: "synthetic-org",
  agentId: "synthetic-agent",
  sessionId: "synthetic-session"
};
const turns = [
  "Ori: [2030-01-02T08:00:00Z] We considered Maple Room last week.",
  "Mina: [2030-01-02T08:01:00Z] I booked Cedar Hall for Friday.",
  "Mina: [2030-01-02T08:02:00Z] No, it is Rowan Hall, not Cedar Hall. I corrected it today.",
  "Assistant: [2030-01-02T08:03:00Z] I acknowledge your correction; this is not an independent booking confirmation.",
  "Ori: [2030-01-02T08:04:00Z] Lunch remains undecided."
];

function fixture(texts = turns, tenant = binding, version = "v1") {
  const document: MemoryDocument = {
    id: "synthetic-conversation",
    text: `DOCUMENT_BODY_MUST_NOT_REACH_CALLBACK\n${texts.join("\n")}`,
    binding: { ...tenant },
    tags: ["synthetic-turn"],
    provenance: {
      sourceUri: "synthetic://conversation",
      channel: "synthetic",
      actor: "synthetic-author",
      sourceUpdatedAt: "2030-01-02T08:04:00Z"
    }
  };
  let offset = 0;
  const chunks: MemoryChunk[] = texts.map((text, index) => {
    const start = offset;
    offset += text.length + 1;
    return {
      id: `${document.id}#${index}`,
      documentId: document.id,
      index,
      total: texts.length,
      text,
      headingPath: [],
      charStart: start,
      charEnd: start + text.length,
      tokenEstimate: Math.ceil(text.length / 4),
      // Opaque hand-authored fixture identity, not a claim to have hashed this text.
      contentHash: `synthetic-${version}-${index}`,
      binding: { ...tenant },
      provenance: { ...document.provenance },
      tags: ["synthetic-turn"],
      format: "prose",
      boundary: "prose",
      rendered: false
    };
  });
  return { document, chunks };
}

class Store implements MemoryIngestStore {
  readonly records = new Map<string, MemoryRecord>();
  readonly events: string[] = [];
  puts = 0;
  failAt = Number.POSITIVE_INFINITY;

  async put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
    this.puts += 1;
    this.events.push(`put:${this.puts}`);
    if (this.puts === this.failAt) {
      throw new Error("synthetic put failure");
    }
    const record: MemoryRecord = {
      ...input,
      id: `record-${this.puts}`,
      createdAt: "2030-01-03T00:00:00Z",
      updatedAt: "2030-01-03T00:00:00Z"
    };
    this.records.set(record.id, record);
    return record;
  }

  async list(scope?: MemoryRecord["scope"]): Promise<MemoryRecord[]> {
    return [...this.records.values()].filter((record) => scope === undefined || record.scope === scope);
  }

  async delete(id: string, options?: { readonly redactContent?: boolean }): Promise<boolean> {
    this.events.push(`delete:${id}:${options?.redactContent === true}`);
    return this.records.delete(id);
  }
}

function run(store: Store, data = fixture(), extra: Omit<ContextOptions, "store"> = {}) {
  const options: ContextOptions = { store, ...extra };
  return ingestChunkedDocument(data.document, data.chunks, options, facts);
}

function proposal(input: ContextInput): Proposal | undefined {
  if (!input.targetChunkId.endsWith("#2")) {
    return undefined;
  }
  return {
    narrative: "Mina corrected the Friday reservation to Rowan Hall, not Cedar Hall.",
    keys: ["reservation correction", "Rowan Hall Friday"],
    supports: input.chunks
      .filter((chunk) => chunk.chunkId.endsWith("#1") || chunk.chunkId.endsWith("#2"))
      .map((chunk) => ({ chunkId: chunk.chunkId, start: 0, end: chunk.text.length }))
  };
}

function at(records: readonly MemoryRecord[], index = 2): MemoryRecord {
  const record = records.find((entry) => (entry.metadata?.ingest as JsonObject)?.chunkIndex === index);
  if (record === undefined) {
    throw new Error(`missing synthetic chunk ${index}`);
  }
  return record;
}

function sidecar(record: MemoryRecord): JsonObject {
  expect(record.metadata?.contextSidecar).toBeDefined();
  return record.metadata!.contextSidecar as JsonObject;
}

function noSidecars(records: readonly MemoryRecord[]) {
  for (const record of records) {
    expect(record.metadata?.gist).toBeUndefined();
    expect(record.metadata?.contextSidecar).toBeUndefined();
  }
}

function gate(seen: string[], events: string[] = []): Gate {
  return {
    screen(candidate: { content: { text: string } }) {
      const text = candidate.content.text;
      seen.push(text);
      events.push("screen");
      const blocked = text.includes("refuse-source") || text.includes("refuse-derived");
      const masked = text.includes("private-contact");
      return {
        blocked,
        blockedBy: blocked ? ["synthetic-detector"] : [],
        findings: masked ? [{ kind: "synthetic.mask" }] : [],
        content: { text: text.replaceAll("private-contact", "[MASKED]") },
        guardMetadata: masked ? { memoryGuard: { stage: text.startsWith("Mina:") ? "source" : "derived" } } : {}
      };
    }
  } as unknown as Gate;
}

describe("same-document context sidecar contract", () => {
  it("control: absent callback preserves raw records and opt-in gist default", async () => {
    const store = new Store();
    const data = fixture();
    const receipt = await run(store, data);
    const records = await store.list();
    expect(receipt.chunkCount).toBe(turns.length);
    expect(records.map((record) => record.content)).toEqual(turns);
    noSidecars(records);
    expect(DEFAULT_MEMORY_GIST_RESCUE).toBe(false);
    for (const record of records) {
      expect(record.tags).toEqual(["synthetic-turn"]);
      expect(sameTenancy(record, binding)).toBe(true);
      expect((record.metadata?.ingest as JsonObject).contextGeneration).toBeUndefined();
      expect((record.metadata?.ingest as JsonObject).screenedContentSha256).toBeUndefined();
    }
  });

  it("derives supported correction while preserving raw chronology and provenance", async () => {
    const store = new Store();
    const data = fixture();
    await run(store, data, { contextSidecar: proposal });
    const records = await store.list();
    const target = at(records);
    expect(target.metadata?.gist).toContain("reservation correction");
    expect(target.metadata?.gist).toContain("not Cedar Hall");
    expect(records.map((record) => record.content)).toEqual(turns);
    expect(target.tags).toEqual(data.chunks[2]!.tags);
    const provenance = sidecar(target);
    expect(provenance).toMatchObject({
      version: 1,
      screenedContentSha256: createHash("sha256").update(target.content, "utf8").digest("hex"),
      documentId: data.document.id,
      sourceUri: data.document.provenance.sourceUri,
      chunkId: data.chunks[2]!.id,
      originalContentHash: data.chunks[2]!.contentHash,
      coordinateSpace: "screened-utf16",
      binding
    });
    const ingest = target.metadata!.ingest as JsonObject;
    expect(provenance.generation).toBe(ingest.contextGeneration);
    expect(provenance.generation).not.toBe(ingest.ingestedAt);
    expect(provenance.generation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    for (const record of records) {
      expect(record.metadata!.ingest).toMatchObject({
        contextGeneration: provenance.generation,
        screenedContentSha256: createHash("sha256").update(record.content, "utf8").digest("hex")
      });
    }
    expect(provenance.supports).toEqual([1, 2].map((index) => ({
      chunkId: data.chunks[index]!.id,
      originalContentHash: data.chunks[index]!.contentHash,
      screenedContentSha256: createHash("sha256").update(data.chunks[index]!.text, "utf8").digest("hex"),
      start: 0,
      end: data.chunks[index]!.text.length
    })));
    expect(target.metadata!.ingest).toMatchObject({
      sourceUpdatedAt: data.document.provenance.sourceUpdatedAt,
      actor: data.document.provenance.actor,
      contentHash: data.chunks[2]!.contentHash
    });
    expect(JSON.parse(JSON.stringify(provenance))).toEqual(provenance);
  });

  it("passes only fresh bounded screened neighbors after all source screening", async () => {
    const data = fixture(turns.map((text) => `${text} private-contact`));
    const store = new Store();
    const seen: string[] = [];
    const events: string[] = [];
    const inputs: ContextInput[] = [];
    await run(store, data, {
      writeGate: gate(seen, events),
      contextSidecar(input) {
        events.push("callback");
        inputs.push(input);
        return proposal(input);
      }
    });
    expect(inputs).toHaveLength(data.chunks.length);
    expect(events.slice(0, data.chunks.length)).toEqual(data.chunks.map(() => "screen"));
    const target = inputs.find((input) => input.targetChunkId.endsWith("#2"))!;
    expect(target.chunks.map((chunk) => chunk.chunkId)).toEqual(data.chunks.slice(1, 4).map((chunk) => chunk.id));
    expect(target.binding).not.toBe(data.document.binding);
    expect(JSON.stringify(inputs)).not.toContain("private-contact");
    expect(JSON.stringify(inputs)).not.toContain("DOCUMENT_BODY_MUST_NOT_REACH_CALLBACK");
    for (const input of inputs) {
      expect(input.chunks.length).toBeLessThanOrEqual(3);
      for (const chunk of input.chunks) {
        expect(chunk.text.length).toBeLessThanOrEqual(4096);
        expect(Object.keys(chunk).sort()).toEqual(["chunkId", "originalContentHash", "text"]);
      }
    }
  });

  it("screens derived gist before any put without duplicating unchecked text", async () => {
    const store = new Store();
    const data = fixture(turns.map((text) => text.startsWith("Mina:") ? `${text} private-contact` : text));
    const seen: string[] = [];
    await run(store, data, {
      writeGate: gate(seen, store.events),
      contextSidecar(input) {
        const output = proposal(input);
        return output === undefined ? undefined : {
          ...output,
          narrative: "Derived private-contact reservation correction",
          keys: ["private-contact"],
          unchecked: "MUST_NOT_COPY_CALLBACK_EXTRAS",
          sourceUri: "synthetic://forged"
        };
      }
    });
    const target = at(await store.list());
    expect(target.metadata?.gist).toContain("[MASKED]");
    expect(seen.some((text) => text.startsWith("Derived private-contact"))).toBe(true);
    expect(store.events.lastIndexOf("screen")).toBeLessThan(store.events.indexOf("put:1"));
    expect(JSON.stringify(target.metadata)).not.toContain("private-contact");
    expect(JSON.stringify(target.metadata)).not.toContain("MUST_NOT_COPY_CALLBACK_EXTRAS");
    expect(sidecar(target).sourceUri).toBe(data.document.provenance.sourceUri);
    expect(target.metadata?.memoryGuard).toEqual({ stage: "source" });
  });

  it("omits an ambiguous referent when the callback abstains", async () => {
    const store = new Store();
    let calls = 0;
    await run(store, fixture(["Mina: Rowan Hall and Cedar Hall are open.", "Ori: It is unavailable."]), {
      contextSidecar() {
        calls += 1;
        return undefined;
      }
    });
    expect(calls).toBe(2);
    noSidecars(await store.list());
  });

  it("rejects malformed output and every invalid screened support boundary", async () => {
    const invalid: ((valid: Proposal) => unknown)[] = [
      () => "not-an-object",
      () => null,
      () => [],
      (valid) => ({ ...valid, narrative: 42 }),
      (valid) => ({ ...valid, narrative: "" }),
      (valid) => ({ ...valid, keys: "not-an-array" }),
      (valid) => ({ ...valid, supports: "not-an-array" }),
      (valid) => ({ ...valid, supports: [null] }),
      (valid) => ({ ...valid, supports: [{ ...valid.supports[0], chunkId: 42 }] }),
      (valid) => ({ ...valid, supports: [{ ...valid.supports[0], start: 2, end: 1 }] }),
      (valid) => ({ ...valid, narrative: "n".repeat(1025) }),
      (valid) => ({ ...valid, keys: Array(9).fill("key") }),
      (valid) => ({ ...valid, keys: ["k".repeat(129)] }),
      (valid) => ({ ...valid, keys: [42] }),
      (valid) => ({ ...valid, supports: [] }),
      (valid) => ({ ...valid, supports: Array(9).fill(valid.supports[0]) }),
      (valid) => ({ ...valid, supports: [{ chunkId: "synthetic-conversation#0", start: 0, end: 1 }] }),
      (valid) => ({ ...valid, supports: [{ chunkId: "other-document#2", start: 0, end: 1 }] }),
      ...[-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY].map((start) => (valid: Proposal) => ({
        ...valid,
        supports: [{ ...valid.supports[0], start }]
      })),
      ...[0, 0.5, 99999, Number.NaN, Number.POSITIVE_INFINITY].map((end) => (valid: Proposal) => ({
        ...valid,
        supports: [{ ...valid.supports[0], end }]
      }))
    ];
    for (const corrupt of invalid) {
      const store = new Store();
      let calls = 0;
      await run(store, fixture(), {
        contextSidecar(input) {
          calls += 1;
          const valid = proposal(input);
          return valid === undefined ? undefined : corrupt(valid);
        }
      });
      expect(calls).toBe(turns.length);
      noSidecars(await store.list());
      expect((await store.list()).map((record) => record.content)).toEqual(turns);
    }
  });

  it("accepts exact caps and screened UTF16 half-open support coordinates", async () => {
    const store = new Store();
    const text = `Mina: \u{1F600}${"x".repeat(4088)}`;
    expect(text.length).toBe(4096);
    let calls = 0;
    await run(store, fixture([text]), {
      contextSidecar(input) {
        calls += 1;
        return {
          narrative: "n".repeat(1024),
          keys: Array.from({ length: 8 }, (_, index) => `${index}${"k".repeat(127)}`),
          supports: Array.from({ length: 8 }, (_, index) => ({
            chunkId: input.targetChunkId,
            start: index,
            end: index + 1
          }))
        };
      }
    });
    expect(calls).toBe(1);
    const record = at(await store.list(), 0);
    expect((record.metadata?.gist as string).length).toBeLessThanOrEqual(2057);
    expect(sidecar(record).coordinateSpace).toBe("screened-utf16");
    expect(sidecar(record).supports).toHaveLength(8);
  });

  it("omits oversized neighbor context rather than truncating its support", async () => {
    const store = new Store();
    const data = fixture(["Mina: before", "x".repeat(4097), "Ori: after", "Assistant: far enough"]);
    const visited: string[] = [];
    await run(store, data, {
      contextSidecar(input) {
        visited.push(input.targetChunkId);
        return undefined;
      }
    });
    expect(visited).toEqual([data.chunks[3]!.id]);
    noSidecars(await store.list());
    expect(at(await store.list(), 1).content).toHaveLength(4097);
  });

  it("refuses cross-source cross-binding and duplicate-identity windows", async () => {
    for (const mutate of [
      (chunk: MemoryChunk) => ({ ...chunk, provenance: { ...chunk.provenance, sourceUri: "synthetic://other" } }),
      (chunk: MemoryChunk) => ({ ...chunk, binding: { ...chunk.binding, orgId: "other-org" } }),
      (chunk: MemoryChunk) => ({ ...chunk, documentId: "other-document" }),
      (chunk: MemoryChunk) => ({ ...chunk, id: "synthetic-conversation#2" })
    ]) {
      const store = new Store();
      const data = fixture();
      data.chunks[1] = mutate(data.chunks[1]!);
      let targetCalled = false;
      await run(store, data, {
        contextSidecar(input) {
          if (input.targetChunkId.endsWith("#2")) {
            targetCalled = true;
          }
          return proposal(input);
        }
      });
      expect(targetCalled).toBe(false);
      expect(at(await store.list()).metadata?.gist).toBeUndefined();
    }
  });

  it("callback projection cannot mutate original raw source or tenant binding", async () => {
    const store = new Store();
    const data = fixture();
    const original = JSON.stringify(data);
    let calls = 0;
    await run(store, data, {
      contextSidecar(input) {
        calls += 1;
        const output = proposal(input);
        try {
          (input.binding as { orgId: string }).orgId = "forged-org";
          (input.chunks[0] as { text: string }).text = "forged-text";
          (input.chunks[0] as { originalContentHash: string }).originalContentHash = "forged-hash";
        } catch {
          // Frozen projections are also an acceptable implementation.
        }
        return output;
      }
    });
    expect(calls).toBe(turns.length);
    expect(JSON.stringify(data)).toBe(original);
    const records = await store.list();
    expect(records.map((record) => record.content)).toEqual(turns);
    expect(records.every((record) => sameTenancy(record, binding))).toBe(true);
    const accepted = at(records).metadata?.contextSidecar;
    if (accepted !== undefined) {
      expect(JSON.stringify(accepted)).not.toContain("forged-");
    } else {
      // Rejecting a mutated projection is safe; trusting its forged provenance is not.
      expect(at(records).metadata?.gist).toBeUndefined();
    }
  });

  it("neighbor-only proposal names never enter target verbatim entity admission", async () => {
    const store = new Store();
    const texts = [...turns];
    texts[1] = "Mina: The Lumen Project owns the reservation.";
    let calls = 0;
    await run(store, fixture(texts), {
      contextSidecar(input) {
        calls += 1;
        return proposal(input);
      },
      passes: {
        candidates: {
          id: "synthetic-candidate-pass",
          async propose() {
            return [{ name: "Lumen Project" }];
          }
        }
      }
    });
    expect(calls).toBe(turns.length);
    const target = at(await store.list());
    expect(target.metadata?.gist).toBeDefined();
    expect(JSON.stringify(target.metadata?.entities).toLowerCase()).not.toContain("lumen project");
    expect(JSON.stringify(target.metadata?.extraction).toLowerCase()).not.toContain("lumen project");
  });

  it("reingest recomputes current-generation provenance and callback-off removes sidecars", async () => {
    const store = new Store();
    const first = await run(store, fixture(), { contextSidecar: proposal });
    expect(at(await store.list()).metadata?.gist).toBeDefined();
    const texts = [...turns];
    texts[2] = "Mina: [2030-01-03T08:02:00Z] No, it is Birch Hall now, not Rowan Hall.";
    const next = fixture(texts, binding, "v2");
    const second = await run(store, next, {
      contextSidecar(input) {
        const valid = proposal(input);
        return valid === undefined ? undefined : { ...valid, narrative: "Mina corrected it to Birch Hall.", keys: ["Birch Hall"] };
      }
    });
    expect((await store.list()).map((record) => record.id)).toEqual(second.recordIds);
    expect(first.recordIds.every((id) => !store.records.has(id))).toBe(true);
    const target = at(await store.list());
    expect(target.metadata?.gist).toContain("Birch Hall");
    expect(JSON.stringify(sidecar(target))).not.toContain("synthetic-v1");
    expect(sidecar(target).originalContentHash).toBe(next.chunks[2]!.contentHash);
    await run(store, next);
    noSidecars(await store.list());
    expect((await store.list()).map((record) => record.content)).toEqual(texts);
  });

  it("full tenancy isolates identical document ids across every optional tenant field", async () => {
    for (const field of ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const) {
      const store = new Store();
      const other = fixture(turns, { ...binding, [field]: `other-${field}` });
      await run(store, other, { contextSidecar: proposal });
      const untouched = await store.list();
      expect(at(untouched).metadata?.gist).toBeDefined();
      await run(store, fixture(), { contextSidecar: proposal });
      await run(store, fixture());
      const remaining = await store.list();
      expect(remaining.filter((record) => sameTenancy(record, other.document.binding))).toEqual(untouched);
      noSidecars(remaining.filter((record) => sameTenancy(record, binding)));
    }
  });

  it("whole-source removal deletes all colocated sidecars without touching other tenancy", async () => {
    const store = new Store();
    const other = fixture(turns, { ...binding, orgId: "other-org" });
    await run(store, fixture(), { contextSidecar: proposal });
    await run(store, other, { contextSidecar: proposal });
    const before = await store.list();
    expect(before.some((record) => record.metadata?.contextSidecar !== undefined)).toBe(true);
    const untouched = before.filter((record) => sameTenancy(record, other.document.binding));
    for (const record of before) {
      if (ingestDocumentIdOf(record) === other.document.id && sameTenancy(record, binding)) {
        await store.delete(record.id, { redactContent: true });
      }
    }
    expect(await store.list()).toEqual(untouched);
    // Intentionally no claim about deleting one support while its target survives.
  });

  it.each(["abstain", "proposal", "derived-screen"] as const)("aborting during %s sidecar work preserves the old generation without writes", async (stage) => {
    const store = new Store();
    const data = fixture();
    await run(store, data, { contextSidecar: proposal });
    const old = await store.list();
    const oldPuts = store.puts;
    const oldEvents = [...store.events];
    const controller = new AbortController();
    const screened = gate([]);
    let calls = 0;
    await expect(run(store, data, {
      signal: controller.signal,
      writeGate: {
        ...screened,
        screen(candidate) {
          if (stage === "derived-screen" && candidate.content.text?.startsWith("Mina corrected")) controller.abort();
          return screened.screen(candidate);
        }
      },
      contextSidecar(input) {
        calls += 1;
        if (stage !== "derived-screen") controller.abort();
        return stage === "proposal" ? { narrative: "Supported synthetic note", keys: [],
          supports: [{ chunkId: input.targetChunkId, start: 0, end: 1 }] } : stage === "derived-screen" ? proposal(input) : undefined;
      }
    })).rejects.toMatchObject({ code: "MEMEXT_ABORTED" });
    expect(calls).toBeGreaterThan(0);
    if (stage !== "derived-screen") expect(calls).toBe(1);
    expect(store.puts).toBe(oldPuts);
    expect(store.events).toEqual(oldEvents);
    expect(await store.list()).toEqual(old);
  });

  it("callback failure preserves raw evidence or aborts before replacing old generation", async () => {
    const store = new Store();
    await run(store, fixture());
    const old = await store.list();
    let calls = 0;
    let failed = false;
    try {
      await run(store, fixture(), {
        contextSidecar() {
          calls += 1;
          throw new Error("synthetic callback failure");
        }
      });
    } catch {
      failed = true;
    }
    expect(calls).toBeGreaterThan(0);
    if (failed) {
      expect(await store.list()).toEqual(old);
    } else {
      expect((await store.list()).map((record) => record.content)).toEqual(turns);
      noSidecars(await store.list());
    }
  });

  it("derived rejection never persists refused text or damages old generation", async () => {
    const store = new Store();
    await run(store, fixture(), { contextSidecar: proposal });
    const old = await store.list();
    expect(at(old).metadata?.gist).toBeDefined();
    const seen: string[] = [];
    let failed = false;
    try {
      await run(store, fixture(), {
        writeGate: gate(seen),
        contextSidecar(input) {
          const valid = proposal(input);
          return valid === undefined ? undefined : { ...valid, narrative: "refuse-derived" };
        }
      });
    } catch {
      failed = true;
    }
    expect(seen.some((text) => text.includes("refuse-derived"))).toBe(true);
    expect(JSON.stringify(await store.list())).not.toContain("refuse-derived");
    if (failed) {
      expect(await store.list()).toEqual(old);
    } else {
      noSidecars(await store.list());
      expect((await store.list()).map((record) => record.content)).toEqual(turns);
    }
  });

  it("control: blocked source prevents callback and preserves old generation", async () => {
    const store = new Store();
    await run(store);
    const old = await store.list();
    let calls = 0;
    await expect(run(store, fixture(["refuse-source"]), {
      writeGate: gate([]),
      contextSidecar() {
        calls += 1;
        return undefined;
      }
    })).rejects.toMatchObject({ code: "MEMING_WRITE_BLOCKED" });
    expect(calls).toBe(0);
    expect(await store.list()).toEqual(old);
  });

  it("control: failed put rolls back new records before erasing old generation", async () => {
    const store = new Store();
    await run(store);
    const old = await store.list();
    store.failAt = store.puts + 2;
    await expect(run(store)).rejects.toThrow("synthetic put failure");
    expect(await store.list()).toEqual(old);
    expect(store.events).toContain(`delete:record-${store.failAt - 1}:true`);
  });

  it("failed put preserves existing sidecars with the old raw generation", async () => {
    const store = new Store();
    await run(store, fixture(), { contextSidecar: proposal });
    const old = await store.list();
    expect(at(old).metadata?.gist).toBeDefined();
    store.failAt = store.puts + 2;
    await expect(run(store, fixture(turns, binding, "v2"), { contextSidecar: proposal })).rejects.toThrow("synthetic put failure");
    expect(await store.list()).toEqual(old);
  });

  it("same-clock identical ingests receive distinct UUID generations including abstainers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-03T00:00:00.000Z"));
    try {
      const store = new Store();
      await run(store, fixture(), { contextSidecar: proposal });
      const first = await store.list();
      await run(store, fixture(), { contextSidecar: proposal });
      const second = await store.list();
      const a = at(first).metadata!.ingest as JsonObject;
      const b = at(second).metadata!.ingest as JsonObject;
      expect(a.ingestedAt).toBe(b.ingestedAt);
      expect(a.contextGeneration).toBeDefined();
      expect(b.contextGeneration).toBeDefined();
      expect(a.contextGeneration).not.toBe(b.contextGeneration);
      for (const record of second) {
        expect((record.metadata!.ingest as JsonObject).contextGeneration).toBe(b.contextGeneration);
      }
      expect(at(second, 1).metadata?.gist).toBeUndefined();
      expect(second.map((record) => record.content)).toEqual(turns);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fingerprints exact screened UTF8 bytes without JSON encoding or Unicode normalization", async () => {
    const texts = [...turns];
    texts[1] = 'Mina: private-contact é "quoted" \\ path\nnext';
    texts[2] = 'Mina: private-contact é \u{1F600} reservation correction';
    const data = fixture(texts);
    const store = new Store();
    await run(store, data, { writeGate: gate([]), contextSidecar: proposal });
    const records = await store.list();
    const target = at(records);
    const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    for (const index of [1, 2]) {
      const record = at(records, index);
      expect(record.content).toBe(texts[index]!.replaceAll("private-contact", "[MASKED]"));
      expect((record.metadata!.ingest as JsonObject).screenedContentSha256).toBe(digest(record.content));
      expect((record.metadata!.ingest as JsonObject).screenedContentSha256).not.toBe(digest(JSON.stringify(record.content)));
      expect((record.metadata!.ingest as JsonObject).screenedContentSha256).not.toBe(digest(texts[index]!));
    }
    expect(digest(at(records, 1).content)).not.toBe(digest(at(records, 1).content.normalize("NFC")));
    expect(sidecar(target).screenedContentSha256).toBe(digest(target.content));
    expect(sidecar(target).supports).toEqual([1, 2].map((index) => ({
      chunkId: data.chunks[index]!.id,
      originalContentHash: data.chunks[index]!.contentHash,
      screenedContentSha256: digest(at(records, index).content),
      start: 0,
      end: at(records, index).content.length
    })));
  });

  it("standalone sidecar gist falls back to raw text within a fixed admitted multiset", async () => {
    const store = new Store();
    await run(store, fixture(), { contextSidecar: proposal });
    const records = await store.list();
    const target = at(records);
    expect(target.metadata?.gist).toContain("reservation correction");
    expect(memoryGistTextOf(target)).toBe(memoryGistTextOf({ content: target.content, tags: target.tags }));
    expect(memoryGistTextOf(target)).not.toContain("reservation correction");
    const admitted = [at(records, 0), at(records, 1), at(records, 3), target];
    const scoreOf = memoryGistScoreOf({
      queryEmbedding: [1, 0],
      gistEmbeddings: new Map([
        ...admitted.map((record) => [record.id, memoryGistTextOf(record).includes("reservation correction") ? [1, 0] : [0, 1]] as const),
        ["not-admitted", [1, 0]]
      ])
    });
    // Requiring a margin prevents a zero-score raw fallback from looking like supported rescue.
    const result = promoteGistRescueRanking(admitted, scoreOf, { anchors: 1, cutoff: 3, margin: true });
    expect(result.ordered).toEqual(admitted);
    expect(result.rescues.size).toBe(0);
    expect(result.ordered[0]).toBe(admitted[0]);
    expect(result.ordered.map((record) => record.id).sort()).toEqual(admitted.map((record) => record.id).sort());
    expect(result.ordered.every((record) => admitted.includes(record))).toBe(true);
    expect(result.ordered[3]!.content).toBe(turns[2]);
    expect(result.ordered.some((record) => record.id === "not-admitted")).toBe(false);
  });

  it("control: existing authored-gist consumer is ranking-only with fixed vectors", () => {
    const candidates = [
      { id: "anchor", content: "Ori: unchanged anchor", tags: [] },
      { id: "distractor", content: "Mina: unrelated", tags: [] },
      { id: "supported", content: turns[2]!, tags: [], metadata: { gist: "  reservation correction  " } }
    ];
    expect(memoryGistTextOf(candidates[2]!)).toBe("reservation correction");
    const scoreOf = memoryGistScoreOf({
      queryEmbedding: [1, 0],
      gistEmbeddings: new Map([["supported", [1, 0]], ["absent", [1, 0]]])
    });
    const result = promoteGistRescueRanking(candidates, scoreOf, { anchors: 1, cutoff: 2 });
    expect(result.ordered).toEqual([candidates[0], candidates[2], candidates[1]]);
    expect(result.ordered[1]).toBe(candidates[2]);
  });
});
