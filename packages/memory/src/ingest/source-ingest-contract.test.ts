import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import type { MemoryExtractionPasses } from "../extract/passes.js";
import { ingestMemorySource } from "./connector-registry.js";
import { ingestMemoryDocument, type MemoryIngestStore } from "./pipeline.js";
import { MemoryIngestError } from "./types.js";

function memoryStore(): MemoryIngestStore & { records: MemoryRecord[] } {
  const records: MemoryRecord[] = [];
  let n = 0;
  return {
    records,
    async put(record) {
      const saved = { ...record, id: `r${(n += 1)}`, createdAt: "t", updatedAt: "t" } as MemoryRecord;
      records.push(saved);
      return saved;
    },
    async list() { return [...records]; },
    async delete(id) {
      const i = records.findIndex((r) => r.id === id);
      if (i < 0) return false;
      records.splice(i, 1);
      return true;
    }
  };
}

const binding = { scope: "workspace", workspaceId: "ws-1" } as const;
const source = { uri: "file:///runbook.txt", text: "Restart the queue worker when the backlog passes ten thousand jobs." };

async function refusal(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return error instanceof MemoryIngestError ? error.code : `other: ${String(error)}`;
  }
  return undefined;
}

describe("ingestMemorySource checks the document like ingestMemoryDocument", () => {
  it("refuses an empty or blank id", async () => {
    const store = memoryStore();
    expect(await refusal(() => ingestMemorySource(source, { id: "", binding, actor: "ops" }, { store }))).toBe("MEMING_INVALID_DOCUMENT");
    expect(await refusal(() => ingestMemorySource(source, { id: "  ", binding, actor: "ops" }, { store }))).toBe("MEMING_INVALID_DOCUMENT");
    expect(store.records).toEqual([]);
  });

  it("refuses an empty actor", async () => {
    const store = memoryStore();
    expect(await refusal(() => ingestMemorySource(source, { id: "runbook", binding, actor: "" }, { store }))).toBe("MEMING_INVALID_DOCUMENT");
    expect(store.records).toEqual([]);
  });
});

describe("a source's title is stored", () => {
  it("records the title on every chunk's metadata and as a tag, without changing the chunk text", async () => {
    const store = memoryStore();
    await ingestMemorySource(source, { id: "runbook", binding, actor: "ops", title: "Queue Runbook" }, { store });
    expect(store.records.length).toBeGreaterThan(0);
    for (const record of store.records) {
      const ingest = record.metadata?.ingest as Record<string, unknown>;
      expect(ingest.title).toBe("Queue Runbook");
      expect(record.tags).toContain("queue runbook");
      expect(record.content).toBe(source.text);
    }
  });

  it("keeps the title on an ordinary document's chunks too", async () => {
    const store = memoryStore();
    await ingestMemoryDocument(
      { id: "doc", text: source.text, title: "Queue Runbook", binding, provenance: { sourceUri: "file:///doc", channel: "test", actor: "ops" } },
      { store }
    );
    expect((store.records[0]!.metadata?.ingest as Record<string, unknown>).title).toBe("Queue Runbook");
  });
});

describe("ingestion forwards model extraction passes", () => {
  it("runs the candidate pass on every chunk of a document and a source", async () => {
    const seen: string[] = [];
    const passes: MemoryExtractionPasses = {
      candidates: { id: "fake-candidates", async propose(input) { seen.push(input.text); return []; } }
    };
    await ingestMemoryDocument(
      { id: "doc", text: source.text, binding, provenance: { sourceUri: "file:///doc", channel: "test", actor: "ops" } },
      { store: memoryStore(), passes }
    );
    await ingestMemorySource(source, { id: "src", binding, actor: "ops" }, { store: memoryStore(), passes });
    expect(seen).toEqual([source.text, source.text]);
  });
});
