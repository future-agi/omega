import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemorySource } from "./connector-registry.js";
import { readHtmlNodes } from "./connector-html.js";

const binding = { scope: "workspace", workspaceId: "ws-1" } as const;
const spec = { id: "policy", binding, actor: "ops" };

describe("a cancelled re-ingest never destroys the stored document", () => {
  it("an already-aborted signal rejects with MEMEXT_ABORTED and the old generation is still stored and searchable", async () => {
    const store = new InMemoryMemoryStore();
    await ingestMemorySource({ uri: "file:///policy.txt", text: "Refunds above 500 need a finance manager." }, spec, { store });
    const before = await store.list("workspace");
    const ctl = new AbortController();
    ctl.abort();
    await expect(ingestMemorySource({ uri: "file:///policy.txt", text: "Refunds above 900 need a finance manager." }, spec, { store, signal: ctl.signal })).rejects.toMatchObject({ code: "MEMEXT_ABORTED" });
    expect((await store.list("workspace")).map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect((await store.list("workspace")).map((r) => r.content).join(" ")).toContain("above 500");
  });
  it("an abort while the first chunk is extracting leaves every chunk of the previous generation", async () => {
    const store = new InMemoryMemoryStore();
    const long = (tag: string) => Array.from({ length: 30 }, (_, i) => `${tag} paragraph ${i} carries a sentence long enough to be its own chunk of text.`).join("\n\n");
    const chunking = { targetTokens: 40, maxTokens: 60, overlapTokens: 0 };
    await ingestMemorySource({ uri: "file:///l.txt", text: long("old") }, spec, { store, chunking });
    const before = (await store.list("workspace")).map((r) => r.content);
    expect(before.length).toBeGreaterThan(2);
    const ctl = new AbortController();
    const hanging = { id: "m", propose: () => new Promise<never[]>(() => undefined) };
    const pending = ingestMemorySource({ uri: "file:///l.txt", text: long("new") }, spec, { store, chunking, signal: ctl.signal, passes: { candidates: hanging } });
    setTimeout(() => ctl.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: "MEMEXT_ABORTED" });
    expect((await store.list("workspace")).map((r) => r.content)).toEqual(before);
  });
  it("a successful re-ingest still replaces the old generation", async () => {
    const store = new InMemoryMemoryStore();
    await ingestMemorySource({ uri: "file:///policy.txt", text: "Refunds above 500 need a finance manager." }, spec, { store });
    await ingestMemorySource({ uri: "file:///policy.txt", text: "Refunds above 900 need a finance manager." }, spec, { store });
    const all = (await store.list("workspace")).map((r) => r.content).join(" ");
    expect(all).toContain("above 900");
    expect(all).not.toContain("above 500");
  });
});

describe("HTML that ends inside an unclosed block", () => {
  it("a page ending inside an unclosed heading keeps the heading text in the parsed nodes (a heading with no body is not a stored section)", async () => {
    const nodes = JSON.stringify(readHtmlNodes("<p>Intro</p><h2>Release notes for the Vega launch"));
    expect(nodes).toContain("Release notes for the Vega launch");
  });
  it("a page ending inside an unclosed table row keeps the cell text in the parsed nodes and the stored records", async () => {
    expect(JSON.stringify(readHtmlNodes("<table><tr><th>Name</th></tr><tr><td>Ada Lovelace"))).toContain("Ada Lovelace");
    const store = new InMemoryMemoryStore();
    await ingestMemorySource({ uri: "file:///t.html", text: "<html><body><table><tr><th>Name</th></tr><tr><td>Ada Lovelace wrote the first published program for the Analytical Engine" }, { id: "t", binding, actor: "ops" }, { store });
    expect((await store.list("workspace")).map((r) => r.content).join(" ")).toContain("Ada Lovelace");
  });
});
