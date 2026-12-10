/**
 * The connector surface of the two in-process stores, through the public API only: shared blocks
 * (create / update / attach / detach), links, the operation log, projection, snapshots, describe(),
 * the vector hand-off and the retrieval-index refresh. Run against InMemoryMemoryStore and
 * FileMemoryStore (reloaded from disk) so a behaviour that only one of them has is caught.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEmbedder } from "../embedding.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector } from "./memory.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const bagEmbedder: MemoryEmbedder = {
  id: "test-bag",
  embed: (text: string) => {
    const vector = new Array<number>(8).fill(0);
    for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
      let h = 0;
      for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) % 8;
      vector[h] = (vector[h] ?? 0) + 1;
    }
    return vector;
  }
};

type Factory = (opts?: { embedder?: MemoryEmbedder }) => Promise<{ store: MemoryConnector & { refreshRetrievalIndex(): Promise<number>; vectorSearch: InMemoryMemoryStore["vectorSearch"] }; reopen?: () => MemoryConnector }>;

const factories: Array<[string, Factory]> = [
  ["InMemoryMemoryStore", async (opts) => ({ store: new InMemoryMemoryStore({ embedder: opts?.embedder ?? null }) })],
  [
    "FileMemoryStore",
    async (opts) => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-connector-api-"));
      dirs.push(dir);
      const file = path.join(dir, "memory.json");
      return { store: new FileMemoryStore(file, { embedder: opts?.embedder ?? null }), reopen: () => new FileMemoryStore(file, { embedder: null }) };
    }
  ]
];

describe.each(factories)("%s connector API", (_name, make) => {
  it("blocks: create, update, attach and detach each bump the version, log an operation, and read-only blocks refuse content edits", async () => {
    const { store, reopen } = await make();
    const actor = { agentId: "planner", userId: "ada" };
    const block = await store.createBlock({ label: "runbook", content: "step one", scope: "workspace", workspaceId: "w1", agentIds: ["a1"] }, actor);
    expect(block.version).toBe(1);

    const updated = await store.updateBlock(block.id, { content: "step one, step two", tags: ["ops"] }, actor);
    expect(updated).toMatchObject({ id: block.id, content: "step one, step two", version: 2, tags: ["ops"] });

    const attached = await store.attachBlock(block.id, "a2", actor);
    expect(attached.agentIds).toEqual(["a1", "a2"]);
    expect((await store.attachBlock(block.id, "a2", actor)).agentIds).toEqual(["a1", "a2"]); // idempotent membership
    const detached = await store.detachBlock(block.id, "a1", actor);
    expect(detached.agentIds).toEqual(["a2"]);
    expect(detached.version).toBe(5);

    expect((await store.listBlocks({ ids: [block.id] })).map((b) => b.agentIds)).toEqual([["a2"]]);
    expect(await store.listBlocks({ ids: ["nope"] })).toEqual([]);

    const ops = await store.listOperations({ blockId: block.id });
    expect(ops.map((o) => o.kind)).toEqual(["block.create", "block.update", "block.attach", "block.attach", "block.detach"]);
    expect(ops.every((o) => o.actorAgentId === "planner" && o.actorUserId === "ada")).toBe(true);
    expect(ops[1]).toMatchObject({ before: { content: "step one" }, after: { content: "step one, step two" } });

    await expect(store.updateBlock("missing", { content: "x" })).rejects.toThrow(/Unknown memory block/);
    await expect(store.attachBlock("missing", "a1")).rejects.toThrow(/Unknown memory block/);
    await expect(store.detachBlock("missing", "a1")).rejects.toThrow(/Unknown memory block/);

    const locked = await store.createBlock({ label: "policy", content: "never ship on friday", scope: "workspace", workspaceId: "w1", readOnly: true });
    await expect(store.updateBlock(locked.id, { content: "ship on friday" })).rejects.toThrow(/read-only/);
    expect((await store.listBlocks({ ids: [locked.id] }))[0]!.content).toBe("never ship on friday");

    if (reopen) {
      const again = reopen();
      expect((await again.listBlocks({ ids: [block.id] }))[0]).toMatchObject({ agentIds: ["a2"], version: 5 });
      expect((await again.listOperations({ blockId: block.id })).map((o) => o.kind)).toHaveLength(5);
    }
  });

  it("links: create, list, delete (a second delete is false and logs nothing)", async () => {
    const { store, reopen } = await make();
    const a = await store.put({ scope: "workspace", workspaceId: "w1", content: "deploys run on tuesday", tags: [], importance: 0.5 });
    const b = await store.put({ scope: "workspace", workspaceId: "w1", content: "deploys run on thursday", tags: [], importance: 0.5 });
    const link = await store.createLink({ sourceId: a.id, targetId: b.id, kind: "contradicts", label: "day differs" });
    expect(await store.listLinks()).toEqual([expect.objectContaining({ id: link.id, kind: "contradicts", sourceId: a.id, targetId: b.id })]);
    if (reopen) expect(await reopen().listLinks()).toHaveLength(1);

    expect(await store.deleteLink(link.id, { agentId: "reviewer" })).toBe(true);
    expect(await store.deleteLink(link.id)).toBe(false);
    expect(await store.listLinks()).toEqual([]);
    expect((await store.listOperations({ linkId: link.id })).map((o) => o.kind)).toEqual(["link.create", "link.delete"]);
    if (reopen) expect(await reopen().listLinks()).toEqual([]);
  });

  it("project() shows the scope's records, blocks and links and honours includeOperations:false", async () => {
    const { store } = await make();
    const rec = await store.put({ scope: "workspace", workspaceId: "w1", content: "alpha", tags: ["t"], importance: 0.5 });
    await store.put({ scope: "workspace", workspaceId: "w2", content: "other workspace", tags: [], importance: 0.5 });
    const blk = await store.createBlock({ label: "b", content: "c", scope: "workspace", workspaceId: "w1" });
    await store.createLink({ sourceId: rec.id, targetId: blk.id, kind: "supports" });

    const projection = await store.project({ workspaceId: "w1" });
    const recordNodes = projection.nodes.filter((n) => n.kind === "record").map((n) => n.id);
    expect(recordNodes).toEqual([rec.id]);
    expect(projection.nodes.filter((n) => n.kind === "block").map((n) => n.id)).toEqual([blk.id]);
    expect(projection.edges.some((e) => e.source === rec.id && e.target === blk.id && e.kind === "supports")).toBe(true);
    expect(projection.timeline.length).toBeGreaterThan(0);

    const quiet = await store.project({ workspaceId: "w1", includeOperations: false });
    expect(quiet.timeline.length).toBeLessThan(projection.timeline.length);
  });

  it("snapshot / exportSnapshot / restoreSnapshot round-trip the state and log snapshot operations", async () => {
    const { store } = await make();
    const keep = await store.put({ scope: "workspace", workspaceId: "w1", content: "keep me", tags: [], importance: 0.5 });
    const bundle = await store.exportSnapshot({ label: "before" });
    await store.put({ scope: "workspace", workspaceId: "w1", content: "added after the snapshot", tags: [], importance: 0.5 });
    expect(await store.list()).toHaveLength(2);

    const restored = await store.restoreSnapshot(bundle, { actor: { agentId: "ops" } });
    expect(restored.label).toBe(`restored:${bundle.snapshot.id}`);
    expect((await store.list()).map((r) => r.id)).toEqual([keep.id]);
    expect((await store.listOperations({ kind: "snapshot.restore" }))).toHaveLength(1);
    expect((await store.listOperations({ kind: "snapshot.create" })).length).toBeGreaterThanOrEqual(1);

    const tampered = { ...bundle, records: [] };
    await expect(store.restoreSnapshot(tampered)).rejects.toThrow();
    expect((await store.list()).map((r) => r.id)).toEqual([keep.id]);
  });

  it("describe() states what the store really has, and vectorSearch declines without a backend", async () => {
    const { store } = await make();
    const descriptor = (store as unknown as { describe(): { capabilities: Record<string, unknown> } }).describe();
    expect(descriptor.capabilities).toMatchObject({ sharedBlocks: true, operationLog: true, versionedSnapshots: true, restorableSnapshots: true, vectorSearch: false });
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["workspace"] })).toBeUndefined();
    expect(await store.refreshRetrievalIndex()).toBe(0); // no embedder: nothing is indexed, and it says so
  });

  it("refreshRetrievalIndex() indexes every record when an embedder is configured, and search then ranks by meaning of the words", async () => {
    const { store } = await make({ embedder: bagEmbedder });
    await store.put({ scope: "workspace", workspaceId: "w1", content: "billing invoice overdue reminder", tags: [], importance: 0.5 });
    await store.put({ scope: "workspace", workspaceId: "w1", content: "kubernetes pod restart loop", tags: [], importance: 0.5 });
    expect(await store.refreshRetrievalIndex()).toBe(2);
    const hits = await store.search({ text: "invoice reminder", scopes: ["workspace"], workspaceId: "w1", limit: 1 });
    expect(hits[0]?.record.content).toContain("invoice");
  });
});

describe("a store given a vector backend delegates vectorSearch to it", () => {
  it("InMemoryMemoryStore forwards the request and reports vectorSearch:true", async () => {
    const seen: unknown[] = [];
    const store = new InMemoryMemoryStore({
      embedder: null,
      vectorSource: { id: "fake", vectorSearch: (request) => { seen.push(request); return { matches: [], embedderId: "fake" } as never; } }
    });
    expect(store.describe().capabilities.vectorSearch).toBe(true);
    const answer = await store.vectorSearch({ text: "q", recordIds: ["r1"], scopes: ["workspace"], limit: 3 });
    expect(answer).toBeDefined();
    expect(seen).toEqual([{ text: "q", recordIds: ["r1"], scopes: ["workspace"], limit: 3 }]);
  });

  it("FileMemoryStore forwards the same way", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-connector-vec-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "m.json"), { embedder: null, vectorSource: { vectorSearch: () => undefined } });
    expect(await store.vectorSearch({ text: "q", recordIds: [], scopes: [] })).toBeUndefined();
    expect(store.describe().capabilities.vectorSearch).toBe(true);
  });
});
