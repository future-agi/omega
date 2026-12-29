import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, defineWorkflow, InMemoryMemoryStore, InMemoryTraceSink, inputStep, outputStep, SqliteVectorMemoryStore, workflowEdge, type MemoryEmbedder, type MemoryStore } from "@omega/core";
import { StudioClient, studioAuthorization } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** Deterministic semantic embedder mapping domain concepts to orthogonal axes. */
const conceptEmbedder: MemoryEmbedder = {
  id: "fixture-semantic-embedder",
  embed(text: string): number[] {
    const lower = text.toLowerCase();
    const billing = /(invoice|billing|payment|refund|charge|credit|subscription)/.test(lower) ? 1 : 0;
    const shipping = /(parcel|delivery|courier|tracking|package|shipment)/.test(lower) ? 1 : 0;
    const style = /(concise|brief|terse|bullet|short)/.test(lower) ? 1 : 0;
    return [billing, shipping, style, 0.05];
  }
};

async function setupMemoryServer(memory: MemoryStore) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-memory-search-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const definition = defineWorkflow({
    id: "memory-search-wf",
    name: "Support",
    steps: [inputStep("input"), outputStep("output")],
    edges: [workflowEdge("input", "output")]
  });
  const app = createOmega({ providers: [], memory, trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "support",
    kind: "workflow",
    label: "Support",
    source: { module: "./memory-search.ts", export: "workflow" },
    body: {
      workflow: definition.workflow,
      agents: [],
      tools: [],
      fixture: { workflow: definition.workflow, definition: definition as never, app: app as never }
    }
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({
    project: { name: "memory-search-test", root: dir, source: "manifest", secretValues: [], entries: [entry] },
    devStore
  });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "support" });
  const started = await client.runOnThread(thread.id, { input: {}, sessionId: "session-a", userId: "alice", workspaceId: "ws-a" });
  expect(started.status).toBe("succeeded");
  return { server, client, runId: started.id };
}

describe("GET /studio/v1/runs/{runId}/memory search", () => {
  it("ranks semantic matches by vector similarity while preserving tenant isolation and excluding superseded records", async () => {
    const memory = new InMemoryMemoryStore({ embedder: conceptEmbedder });
    const oldFact = await memory.put({
      scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a",
      content: "Legacy payment term net 60", tags: ["old"], importance: 0.5
    });
    await memory.put({
      scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a",
      content: "Customer asked about refund for duplicate invoice charge", tags: ["finance"], importance: 0.8,
      metadata: { supersedes: [oldFact.id] }
    });
    await memory.put({
      scope: "user", ownerId: "alice", workspaceId: "ws-a",
      content: "Always check parcel courier tracking number first", tags: ["logistics"], importance: 0.7
    });
    await memory.put({
      scope: "user", ownerId: "bob", orgId: "org-b", workspaceId: "ws-b",
      content: "Foreign tenant billing refund record", tags: ["secret"], importance: 0.9
    });

    const { client, runId } = await setupMemoryServer(memory);
    const semantic = await client.getRunMemory(runId, { q: "billing payment", mode: "semantic" });
    expect(semantic.available).toBe(true);
    if (!semantic.available) return;
    expect(semantic.searchMode).toBe("semantic");
    expect(semantic.semanticSearch).toBe(true);
    expect(await client.getRunMemory(runId)).toMatchObject({ available: true, semanticSearch: true });
    expect(semantic.records.map((record) => record.content)).not.toContain("Foreign tenant billing refund record");
    expect(semantic.records.map((record) => record.content)).not.toContain("Legacy payment term net 60");
    expect(semantic.records[0]?.content).toContain("duplicate invoice charge");
    expect(semantic.records[0]?.score).toBeGreaterThan(0);
    expect(semantic.records[0]?.score).toBeLessThanOrEqual(1);
    expect(semantic.records[0]?.matchMode).toBe("semantic");

    const scoped = await client.getRunMemory(runId, { q: "shipment delivery", mode: "semantic", scope: "user" });
    expect(scoped.available).toBe(true);
    if (!scoped.available) return;
    expect(scoped.records.every((record) => record.scope === "user")).toBe(true);
    expect(scoped.records[0]?.content).toContain("parcel courier tracking");
  });

  it("supports lexical mode and falls back to lexical substring/tag matching when semantic search finds no hits", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a",
      content: "Prefers compact bullet summaries", tags: ["formatting", "alpha-tag"], importance: 0.8
    });
    await memory.put({
      scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a",
      content: "Unrelated note about weather", tags: ["misc"], importance: 0.4
    });

    const { client, runId } = await setupMemoryServer(memory);
    const lexical = await client.getRunMemory(runId, { q: "bullet summaries", mode: "lexical" });
    expect(lexical.available).toBe(true);
    if (!lexical.available) return;
    expect(lexical.searchMode).toBe("lexical");
    expect(lexical.records).toHaveLength(1);
    expect(lexical.records[0]?.content).toBe("Prefers compact bullet summaries");
    expect(lexical.records[0]?.matchMode).toBe("lexical");

    const tagFallback = await client.getRunMemory(runId, { q: "lpha-ta", mode: "semantic" });
    expect(tagFallback.available).toBe(true);
    if (!tagFallback.available) return;
    expect(tagFallback.searchMode).toBe("lexical");
    expect(tagFallback.records).toHaveLength(1);
    expect(tagFallback.records[0]?.tags).toContain("alpha-tag");
  });

  it("says that a store without an embedder compares words, in the listing and for a search by meaning", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null });
    const own = { scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a", importance: 0.5, tags: [] } as const;
    await memory.put({ ...own, content: "The learner lives in Lisbon and has a dog named Pastel." });
    await memory.put({ ...own, content: "The exam is on 14 March, and she likes to learn in the mornings." });
    const { client, runId } = await setupMemoryServer(memory);
    expect(await client.getRunMemory(runId)).not.toHaveProperty("semanticSearch");
    const found = await client.getRunMemory(runId, { q: "Which animal does she have?", mode: "semantic" });
    expect(found).toMatchObject({ available: true, searchMode: "lexical" });
    expect(found).not.toHaveProperty("semanticSearch");
    if (!found.available) return;
    expect(found.records.length).toBeGreaterThan(0);
    expect(found.records.map((record) => record.matchMode)).not.toContain("semantic");
  });

  it("asks a vector database for its embedder, not for what the database could do", async () => {
    for (const [embedder, front, able] of [[null, false, false], [null, true, false], [conceptEmbedder, false, true], [conceptEmbedder, true, true]] as const) {
      const inner = await SqliteVectorMemoryStore.open(":memory:", { embedder });
      expect(inner.describe().capabilities.vectorSearch).toBe(true);
      await inner.put({ scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a", content: "Asked about a refund for the invoice", tags: [], importance: 0.5 });
      if (embedder !== null) await inner.indexVectors();
      // A store in front of another one, as the OpenSearch store is: it holds no embedder of its own.
      const memory: MemoryStore = front ? { inner, tenancy: inner.tenancy, describe: () => inner.describe(), put: inner.put.bind(inner),
        list: inner.list.bind(inner), search: inner.search.bind(inner), delete: inner.delete.bind(inner) } as MemoryStore : inner;
      const { client, runId } = await setupMemoryServer(memory);
      const listed = await client.getRunMemory(runId), found = await client.getRunMemory(runId, { q: "refund payment", mode: "semantic" });
      expect(Object.hasOwn(listed, "semanticSearch"), `embedder ${embedder?.id}, front ${front}`).toBe(able);
      expect(found).toMatchObject({ available: true, searchMode: able ? "semantic" : "lexical", records: [{ content: "Asked about a refund for the invoice" }] });
      expect(Object.hasOwn(found, "semanticSearch")).toBe(able);
    }
  });

  it("offers a search by meaning where the store asks another one for its vectors", async () => {
    const record = { scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a", content: "Asked about a refund for the invoice", tags: [], importance: 0.5 } as const;
    const vectorSource = await SqliteVectorMemoryStore.open(":memory:", { embedder: conceptEmbedder });
    const kept = await vectorSource.put(record);
    await vectorSource.indexVectors();
    const memory = new InMemoryMemoryStore({ vectorSource });
    await memory.put({ ...record, id: kept.id });
    const { client, runId } = await setupMemoryServer(memory);
    expect(await client.getRunMemory(runId)).toMatchObject({ available: true, semanticSearch: true });
  });

  it("does not call words a match by meaning when the embedder could not answer", async () => {
    const memory = new InMemoryMemoryStore({ embedder: { id: "down", embed: async () => { throw new Error("offline"); } } });
    await memory.put({ scope: "session", sessionId: "session-a", ownerId: "alice", workspaceId: "ws-a", content: "Prefers compact bullet summaries", tags: [], importance: 0.8 });
    const { client, runId } = await setupMemoryServer(memory);
    expect(await client.getRunMemory(runId, { q: "bullet summaries", mode: "semantic" })).toMatchObject({
      available: true, semanticSearch: true, searchMode: "lexical", records: [{ matchMode: "lexical" }] });
  });

  it("rejects invalid mode, invalid scope, over-long q and unknown parameters with 400", async () => {
    const memory = new InMemoryMemoryStore();
    const { server, runId } = await setupMemoryServer(memory);
    const get = (qs: string) => fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(runId)}/memory?${qs}`, {
      headers: { authorization: studioAuthorization(server.token) }
    });
    for (const [qs, field] of [
      ["mode=vector", "mode"],
      ["scope=tenant", "scope"],
      [`q=${"x".repeat(501)}`, "q"],
      ["bogus=1", "bogus"]
    ] as const) {
      const response = await get(qs);
      expect(response.status, qs).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { field } } });
    }
  });
});
