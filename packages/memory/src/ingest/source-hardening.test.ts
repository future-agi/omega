import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "../types.js";
import { ingestMemorySource, defaultMemoryConnectors, resolveMemoryConnector } from "./connector-registry.js";
import { htmlConnector } from "./connector-html.js";
import { ingestMemoryFeed, type MemorySourcePuller, type MemoryPulledSource } from "./source-pull.js";
import type { MemoryIngestStore } from "./pipeline.js";
import { MemoryIngestError } from "./types.js";

function memoryStore(failPutAt?: number): MemoryIngestStore & { records: MemoryRecord[] } {
  const records: MemoryRecord[] = [];
  let n = 0;
  let puts = 0;
  return {
    records,
    async put(record) {
      puts += 1;
      if (failPutAt !== undefined && puts === failPutAt) throw new Error("disk full");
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
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const spec = (id: string) => ({ id, binding, actor: "ops" });

async function code(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (e) { return e instanceof MemoryIngestError ? e.code : `other: ${(e as Error).message}`; }
  return "none";
}

describe("malformed PDF", () => {
  const cases: Array<[string, Uint8Array]> = [
    ["empty bytes", new Uint8Array(0)],
    ["random binary", Uint8Array.from({ length: 4096 }, (_, i) => (i * 131 + 7) % 256)],
    ["header only", enc("%PDF-1.4\n")],
    ["truncated mid-object", enc("%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[3 0 R]")],
    ["a page whose contents point nowhere", enc("%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n3 0 obj\n<</Type/Page/Parent 2 0 R/Contents 99 0 R>>\nendobj\ntrailer<</Root 1 0 R>>\n%%EOF")],
    ["an encrypted document", enc("%PDF-1.4\n1 0 obj\n<</Type/Catalog>>\nendobj\ntrailer<</Root 1 0 R/Encrypt 9 0 R>>\n%%EOF")]
  ];
  it.each(cases)("%s is refused with a typed ingest error and writes nothing", async (_name, bytes) => {
    const store = memoryStore();
    const result = await code(() => ingestMemorySource({ uri: "file:///x.pdf", bytes, mediaType: "application/pdf" }, spec("pdf"), { store }));
    expect(result).toMatch(/^MEMING_/);
    expect(store.records).toEqual([]);
  });
  it("a PDF over the source-size ceiling is refused before parsing", async () => {
    const huge = new Uint8Array(64 * 1024 * 1024 + 1);
    huge.set(enc("%PDF-1.4\n"));
    const store = memoryStore();
    expect(await code(() => ingestMemorySource({ uri: "file:///big.pdf", bytes: huge, mediaType: "application/pdf" }, spec("big"), { store }))).toMatch(/^MEMING_/);
    expect(store.records).toEqual([]);
  }, 30_000);
});

describe("malformed CSV", () => {
  it("a header-only file produces no records and says why", async () => {
    const store = memoryStore();
    expect(await code(() => ingestMemorySource({ uri: "file:///a.csv", text: "name,age\n" }, spec("c1"), { store }))).toMatch(/^MEMING_/);
    expect(store.records).toEqual([]);
  });
  it("an unterminated quote does not hang, throw untyped, or swallow later rows' identity", async () => {
    const store = memoryStore();
    expect(await code(() => ingestMemorySource({ uri: "file:///b.csv", text: 'name,note\nada,"never closed\nbob,ok\n' }, spec("c2"), { store }))).toBe("none");
    // the open quote runs to the end of the file, so ada's note keeps the rest; ada's identity survives
    const text = store.records.map((r) => r.content).join("\n");
    expect(text).toContain("name: ada");
    expect(text).toContain("never closed");
  });
  it("ragged rows (too few and too many cells) are ingested without losing the row text", async () => {
    const store = memoryStore();
    await ingestMemorySource({ uri: "file:///r.csv", text: "name,city\nada,Paris\nbob\ncy,Rome,extra\n" }, spec("c3"), { store });
    const text = store.records.map((r) => r.content).join("\n");
    for (const needle of ["ada", "Paris", "bob", "cy", "Rome"]) expect(text).toContain(needle);
  });
  it("a BOM and CRLF line endings parse like a clean file", async () => {
    const clean = memoryStore();
    const dirty = memoryStore();
    await ingestMemorySource({ uri: "file:///c.csv", text: "name,city\nada,Paris\n" }, spec("c4"), { store: clean });
    await ingestMemorySource({ uri: "file:///c.csv", text: "﻿name,city\r\nada,Paris\r\n" }, spec("c4"), { store: dirty });
    expect(dirty.records.map((r) => r.content)).toEqual(clean.records.map((r) => r.content));
  });
  it("a hostile cell cannot forge a second header or break the record boundary", async () => {
    const store = memoryStore();
    await ingestMemorySource({ uri: "file:///h.csv", text: 'name,note\nada,"line1\nname: root\nline3"\n' }, spec("c5"), { store });
    expect(store.records).toHaveLength(1);
    expect(store.records.every((r) => r.scope === "workspace" && r.workspaceId === "ws-1")).toBe(true);
    // the quoted cell stays inside ada's note: it does not become a second row or a second header
    expect(store.records[0]!.content).toBe("name: ada\nnote: line1\nname: root\nline3");
    expect(store.records[0]!.content.match(/^name: /gm)).toHaveLength(2);
  });
});

describe("malformed HTML", () => {
  it("unclosed tags still yield the visible text, and script and style never reach memory", async () => {
    const store = memoryStore();
    await ingestMemorySource({ uri: "https://a.test/p", text: "<html><body><h1>Refund policy<p>Refunds need a manager from the finance team.<script>steal(document.cookie)</script><style>.x{}</style><div>and a trailing unclosed block of text" }, spec("h1"), { store });
    const text = store.records.map((r) => r.content).join("\n");
    expect(text).toContain("Refunds need a manager from the finance team");
    const parse = htmlConnector().parse({ uri: "https://a.test/p", text: "<h1>Refund policy<p>Refunds need a manager from the finance team." });
    expect(parse.segments[0]!.headingPath).toContain("Refund policy");
    expect(text).not.toContain("steal(");
    expect(text).not.toContain(".x{}");
  });
  it("a page that is only navigation chrome is refused as empty", async () => {
    const store = memoryStore();
    expect(await code(() => ingestMemorySource({ uri: "https://a.test/n", text: "<html><body><nav><a href='/'>Home</a></nav><footer>(c) 2026</footer></body></html>" }, spec("h2"), { store }))).toMatch(/^MEMING_/);
    expect(store.records).toEqual([]);
  });
  it("deeply nested markup does not overflow the stack", async () => {
    const store = memoryStore();
    const deep = "<div>".repeat(20_000) + "needle fact" + "</div>".repeat(20_000);
    const outcome = await code(() => ingestMemorySource({ uri: "https://a.test/deep", text: `<html><body>${deep}</body></html>` }, spec("h3"), { store }));
    expect(outcome === "none" || /^MEMING_/.test(outcome)).toBe(true);
    if (outcome === "none") expect(store.records.map((r) => r.content).join("")).toContain("needle fact");
  });
});

describe("duplicate sources", () => {
  it("re-ingesting the same id replaces the previous generation instead of doubling it", async () => {
    const store = memoryStore();
    await ingestMemorySource({ uri: "file:///a.txt", text: "Refunds need a manager." }, spec("doc"), { store });
    const first = store.records.length;
    await ingestMemorySource({ uri: "file:///a.txt", text: "Refunds need a director." }, spec("doc"), { store });
    expect(store.records).toHaveLength(first);
    expect(store.records.map((r) => r.content).join("")).toContain("director");
    expect(store.records.map((r) => r.content).join("")).not.toContain("manager");
  });
  it("the same id under two tenants never replaces the other tenant's document", async () => {
    const store = memoryStore();
    await ingestMemorySource({ uri: "file:///a.txt", text: "Alpha tenant fact." }, { id: "shared", binding: { scope: "workspace", workspaceId: "A" }, actor: "ops" }, { store });
    await ingestMemorySource({ uri: "file:///a.txt", text: "Beta tenant fact." }, { id: "shared", binding: { scope: "workspace", workspaceId: "B" }, actor: "ops" }, { store });
    expect(store.records.map((r) => r.workspaceId).sort()).toEqual(["A", "B"]);
  });
  it("a feed that yields one key twice stores the first and warns about the second", async () => {
    const store = memoryStore();
    const puller: MemorySourcePuller = {
      id: "p", sourceKind: "test",
      async *pull() {
        yield { key: "k", source: { uri: "file:///1.txt", text: "first version" } };
        yield { key: "k", source: { uri: "file:///2.txt", text: "second version" } };
      }
    };
    const receipt = await ingestMemoryFeed(puller, { feedId: "f", binding, actor: "ops" }, { store });
    expect(receipt.documentCount).toBe(1);
    expect(receipt.warnings.join(" ")).toMatch(/twice/);
    expect(store.records.map((r) => r.content).join("")).toContain("first version");
  });
});

describe("connector and store failures", () => {
  it("a connector that throws leaves the store as it was and the error reaches the caller", async () => {
    const store = memoryStore();
    await ingestMemorySource({ uri: "file:///a.txt", text: "Original fact." }, spec("doc"), { store });
    const boom = { id: "boom", extensions: [], mediaTypes: [], canHandle: () => true, parse: () => { throw new Error("parser exploded"); } } as never;
    await expect(ingestMemorySource({ uri: "file:///a.txt", text: "New fact." }, spec("doc"), { store, connectors: [boom] })).rejects.toThrow("parser exploded");
    expect(store.records.map((r) => r.content)).toEqual(["Original fact."]);
  });
  it("an unknown format fails closed with a typed error", async () => {
    const store = memoryStore();
    expect(await code(() => ingestMemorySource({ uri: "file:///x.xyz", bytes: Uint8Array.from([0, 1, 2, 3, 255, 254]), mediaType: "application/x-unknown" }, spec("u"), { store }))).toMatch(/^MEMING_/);
    expect(store.records).toEqual([]);
  });
  it("a blank uri is refused", async () => {
    expect(await code(() => ingestMemorySource({ uri: " ", text: "x" }, spec("u"), { store: memoryStore() }))).toBe("MEMING_INVALID_DOCUMENT");
  });
  it("a feed records a failing document and keeps ingesting the next ones", async () => {
    const store = memoryStore();
    const puller: MemorySourcePuller = {
      id: "p", sourceKind: "test",
      async *pull() {
        yield { key: "bad", source: { uri: "file:///x.pdf", bytes: Uint8Array.from([1, 2, 3]), mediaType: "application/pdf" } };
        yield { key: "good", source: { uri: "file:///g.txt", text: "Good fact survives." } };
      }
    };
    const receipt = await ingestMemoryFeed(puller, { feedId: "f", binding, actor: "ops" }, { store });
    expect(receipt.ok).toBe(false);
    expect(receipt.failureCount).toBe(1);
    expect(receipt.documents.filter((d) => d.key === "good")).toHaveLength(1);
    expect(store.records.map((r) => r.content).join("")).toContain("Good fact survives.");
  });
  it("a puller that throws mid-iteration returns an ok=false receipt that keeps what was already ingested", async () => {
    const store = memoryStore();
    const puller: MemorySourcePuller = {
      id: "p", sourceKind: "test",
      async *pull(): AsyncGenerator<MemoryPulledSource> {
        yield { key: "one", source: { uri: "file:///1.txt", text: "Fact one." } };
        throw new Error("connection reset");
      }
    };
    const receipt = await ingestMemoryFeed(puller, { feedId: "f", binding, actor: "ops" }, { store });
    expect(store.records.map((r) => r.content).join("")).toContain("Fact one.");
    expect(receipt.ok).toBe(false);
    expect(receipt.failureCount).toBe(1);
    expect(receipt.documentCount).toBe(1);
    expect(receipt.documents.find((d) => d.key === "one")?.receipt).toBeDefined();
    expect(receipt.warnings.join(" ")).toContain("connection reset");
  });
  it("a store that fails mid-document surfaces the error and a re-ingest repairs the document", async () => {
    const failing = memoryStore(2);
    const text = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} has a sentence long enough to be its own chunk of text.`).join("\n\n");
    await expect(ingestMemorySource({ uri: "file:///l.txt", text }, spec("long"), { store: failing, chunking: { targetTokens: 40, maxTokens: 60, overlapTokens: 0 } })).rejects.toThrow("disk full");
    const partial = failing.records.length;
    await ingestMemorySource({ uri: "file:///l.txt", text }, spec("long"), { store: failing, chunking: { targetTokens: 40, maxTokens: 60, overlapTokens: 0 } });
    expect(failing.records.length).toBeGreaterThan(partial);
    const ids = failing.records.map((r) => (r.metadata?.ingest as { chunkIndex?: number } | undefined)?.chunkIndex);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("an abort during extraction stops the ingest with MEMEXT_ABORTED and stores no further chunk", async () => {
    const store = memoryStore();
    const controller = new AbortController();
    const hanging = { id: "m", propose: () => new Promise<never[]>(() => undefined) };
    const pending = ingestMemorySource({ uri: "file:///a.txt", text: "Refunds need a manager from finance." }, spec("abortable"), { store, signal: controller.signal, passes: { candidates: hanging } });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: "MEMEXT_ABORTED" });
    expect(store.records).toEqual([]);
  });
  it("a hung model pass is abandoned at passTimeoutMs and the document is still stored", async () => {
    const store = memoryStore();
    const hanging = { id: "m", propose: () => new Promise<never[]>(() => undefined) };
    const receipt = await ingestMemorySource({ uri: "file:///a.txt", text: "Refunds need a manager from finance." }, spec("hung"), { store, passTimeoutMs: 30, passes: { candidates: hanging } });
    expect(receipt.recordIds.length).toBeGreaterThan(0);
  });
  it("the built-in connector set resolves a connector for pdf, html, csv and text", () => {
    expect(defaultMemoryConnectors().map((c) => c.id)).toEqual(["tabular", "pdf", "html", "text"]);
    const resolve = (uri: string, text: string) => resolveMemoryConnector({ uri, text }, defaultMemoryConnectors()).id;
    expect(resolve("file:///a.csv", "a,b\n1,2\n")).toBe("tabular");
    expect(resolve("file:///a.html", "<html><body><p>hi there</p></body></html>")).toBe("html");
    expect(resolve("file:///a.txt", "plain words")).toBe("text");
  });
});
