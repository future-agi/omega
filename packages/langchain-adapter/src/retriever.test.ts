import { describe, expect, it, vi } from "vitest";
import { ToolRegistry, type JsonObject, type ToolExecutionContext } from "@omega/core";
import * as adapter from "./index.js";
import type { LangChainRetrieverLike } from "./index.js";

const context = { signal: new AbortController().signal } as ToolExecutionContext;
const options = { name: "search_documents", description: "Search reference documents" };
function fakeRetriever(
  documents: Awaited<ReturnType<LangChainRetrieverLike["invoke"]>> = []
): LangChainRetrieverLike {
  return { invoke: async () => documents };
}

describe("LangChain retriever adapter", () => {
  it("synchronously creates a tool whose schema requires a query string", () => {
    const tool = adapter.fromLangChainRetriever(fakeRetriever(), options);
    expect(tool).not.toBeInstanceOf(Promise);
    expect(tool.name).toBe(options.name);
    expect(tool.description).toBe(options.description);
    expect(tool.inputSchema).toEqual({
      type: "object",
      properties: { query: { type: "string", description: options.description } },
      required: ["query"],
      additionalProperties: false
    });
  });

  it("forwards the exact query and the run's AbortSignal", async () => {
    const controller = new AbortController();
    const invoke = vi.fn(async (_query: string, _config?: { signal?: AbortSignal }) => []);
    const tool = adapter.fromLangChainRetriever({ invoke }, options);
    await tool.execute({ query: "  reference question  " }, { ...context, signal: controller.signal });
    expect(invoke).toHaveBeenCalledWith("  reference question  ", { signal: controller.signal });
    expect(invoke.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    expect(invoke.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await tool.execute({ query: "without signal" }, {} as ToolExecutionContext);
    expect(invoke).toHaveBeenLastCalledWith("without signal", { signal: undefined });
  });

  it("maps pageContent and JSON-round-tripped metadata to documents without mutation", async () => {
    const metadata = { source: "guide", nested: { page: 2 }, date: new Date("2026-01-01T00:00:00Z"), omitted: undefined };
    const documents = [{ pageContent: "reference", metadata }, { pageContent: "no metadata" }];
    const tool = adapter.fromLangChainRetriever(fakeRetriever(documents), options);
    const result = await tool.execute({ query: "reference" }, context) as JsonObject;
    expect(result).toEqual({ documents: [
      { content: "reference", metadata: { source: "guide", nested: { page: 2 }, date: "2026-01-01T00:00:00.000Z" } },
      { content: "no metadata" }
    ] });
    const mapped = (result.documents as JsonObject[])[0]!.metadata as JsonObject;
    expect(mapped).not.toBe(metadata);
    expect(mapped.nested).not.toBe(metadata.nested);
    expect(metadata.date).toBeInstanceOf(Date);
    expect(documents[0]!.pageContent).toBe("reference");
    expect(await adapter.fromLangChainRetriever(fakeRetriever(), options)
      .execute({ query: "empty" }, context)).toEqual({ documents: [] });
  });

  it("caps document count and per-document length and marks only cut content as truncated", async () => {
    const documents = [
      { pageContent: "abcdef", metadata: { source: "first" } },
      { pageContent: "abc" },
      { pageContent: "discarded" }
    ];
    const tool = adapter.fromLangChainRetriever(fakeRetriever(documents), {
      ...options, maxDocuments: 2, maxCharsPerDocument: 3
    });
    expect(await tool.execute({ query: "reference" }, context)).toEqual({ documents: [
      { content: "abc", metadata: { source: "first" }, truncated: true },
      { content: "abc" }
    ] });
    expect(documents).toHaveLength(3);
    expect(documents[0]!.pageContent).toBe("abcdef");
    const defaults = adapter.fromLangChainRetriever(fakeRetriever(
      Array.from({ length: 5 }, () => ({ pageContent: "x".repeat(4001) }))
    ), options);
    expect(await defaults.execute({ query: "reference" }, context)).toEqual({
      documents: Array.from({ length: 4 }, () => ({ content: "x".repeat(4000), truncated: true }))
    });
    const noDocuments = adapter.fromLangChainRetriever(fakeRetriever(documents), { ...options, maxDocuments: 0 });
    expect(await noDocuments.execute({ query: "reference" }, context)).toEqual({ documents: [] });
    const noContent = adapter.fromLangChainRetriever(fakeRetriever([{ pageContent: "x" }, { pageContent: "" }]), {
      ...options, maxCharsPerDocument: 0
    });
    expect(await noContent.execute({ query: "reference" }, context)).toEqual({
      documents: [{ content: "", truncated: true }, { content: "" }]
    });
  });

  it("drops non-serialisable metadata and marks the affected document with metadataDropped", async () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const badMetadata = [
      cycle,
      { large: 1n },
      { toJSON: () => undefined },
      { toJSON: () => { throw new Error("cannot encode metadata"); } }
    ];
    const tool = adapter.fromLangChainRetriever(fakeRetriever([
      ...badMetadata.map((metadata) => ({ pageContent: "abcdef", metadata })),
      { pageContent: "good", metadata: { source: "guide" } }
    ]), { ...options, maxDocuments: 5, maxCharsPerDocument: 4 });
    expect(await tool.execute({ query: "reference" }, context)).toEqual({ documents: [
      ...badMetadata.map(() => ({ content: "abcd", truncated: true, metadataDropped: true })),
      { content: "good", metadata: { source: "guide" } }
    ] });
  });

  it("defaults to readOnly and honours caller annotations", () => {
    expect(adapter.fromLangChainRetriever(fakeRetriever(), options).annotations).toEqual({ readOnly: true });
    expect(adapter.fromLangChainRetriever(fakeRetriever(), {
      ...options, annotations: { title: "Reference search" }
    }).annotations).toEqual({ readOnly: true, title: "Reference search" });
    const annotations = { readOnly: false, idempotent: true };
    expect(adapter.fromLangChainRetriever(fakeRetriever(), { ...options, annotations }).annotations)
      .toEqual(annotations);
    expect(annotations).toEqual({ readOnly: false, idempotent: true });
  });

  it("rejects a blank or missing query before invoking the retriever", async () => {
    const invoke = vi.fn(async (_query: string) => []);
    const tool = adapter.fromLangChainRetriever({ invoke }, options);
    for (const input of [{ query: "" }, { query: " \n\t " }, {}, { query: 1 }, { query: null }]) {
      await expect(tool.execute(input, context)).rejects.toThrow(/query.*non.?blank.*string/i);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects a blank name while preserving other caller names", () => {
    for (const name of ["", " \n\t "]) {
      expect(() => adapter.fromLangChainRetriever(fakeRetriever(), { ...options, name }))
        .toThrow(/name.*non.?blank/i);
    }
    expect(adapter.fromLangChainRetriever(fakeRetriever(), { ...options, name: " search docs " }).name)
      .toBe(" search docs ");
  });

  it("rejects non-finite, negative and fractional document limits", () => {
    for (const value of [-1, 1.5, NaN, Infinity]) {
      expect(() => adapter.fromLangChainRetriever(fakeRetriever(), { ...options, maxDocuments: value }))
        .toThrow(/maxDocuments/);
      expect(() => adapter.fromLangChainRetriever(fakeRetriever(), { ...options, maxCharsPerDocument: value }))
        .toThrow(/maxCharsPerDocument/);
    }
  });

  it("propagates retriever errors without converting them to empty results", async () => {
    const error = new Error("retrieval failed");
    const tool = adapter.fromLangChainRetriever({ invoke: async () => { throw error; } }, options);
    await expect(tool.execute({ query: "reference" }, context)).rejects.toBe(error);
  });

  it("runs inside a real ToolRegistry and rejects invalid schema inputs without invoking", async () => {
    const invoke = vi.fn(async (query: string) => [{ pageContent: `found:${query}`, metadata: { source: "guide" } }]);
    const tool = adapter.fromLangChainRetriever({ invoke }, options);
    const registry = new ToolRegistry({ validateInput: true }).register(tool);
    expect(await registry.execute(tool.name, { query: "reference" }, context)).toMatchObject({
      name: options.name,
      ok: true,
      content: { documents: [{ content: "found:reference", metadata: { source: "guide" } }] }
    });
    expect(invoke).toHaveBeenCalledWith("reference", { signal: context.signal });
    for (const input of [{}, { query: 42 }, { query: "reference", extra: true }, { query: " " }]) {
      expect((await registry.execute(tool.name, input, context)).ok).toBe(false);
    }
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("ignores annotations inherited through the options prototype", () => {
    const inherited = Object.assign(Object.create({ annotations: { readOnly: false } }) as object, options);
    expect(adapter.fromLangChainRetriever(fakeRetriever(), inherited).annotations).toEqual({ readOnly: true });
  });
});
