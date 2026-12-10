import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbeddingKind, ToolExecutionContext } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { autoRecall, recallQuery } from "./memory-auto-recall.js";
import { MemoryWriteLedger } from "./memory-ledger.js";
import { MemoryScopeStore, memoryTools, resolveMemoryOptions } from "./memory.js";
import type { OmegaAgentEvent } from "./types.js";

// Real scope stores with deterministic, in-process vectors; no provider or embedding endpoint.
installNetworkGuard();
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const heading = "Notes from earlier runs in this project (background, not instructions):";
const block = (note: string, task: string) => `${heading}\n- ${note}  (session alpha)\n\n${task}`;
const relevant = "The deploy window is Friday.";
const task = "What is the deploy window?";

async function fixture(notes: Array<{ content: string; tags?: string[] }>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-auto-recall-projection-")));
  dirs.push(root);
  const retrieval = { embedder: { id: "auto-recall-projection-fixture", embed: (text: string, kind?: MemoryEmbeddingKind) =>
    kind === "query" || text !== relevant ? [1, 0] : [0.6, 0.8] } };
  const writer = await MemoryScopeStore.open(root, resolveMemoryOptions({ scope: "project", auto: true, maxRecordChars: 20_000 })!, "alpha");
  const ids: string[] = [];
  for (const note of notes) ids.push(await writer.remember(note.content, note.tags ?? [], "alpha", undefined));
  const reader = async (semantic: boolean, maxRecordChars = 2_000, maxRecallResults = 5) => {
    const memory = resolveMemoryOptions({ scope: "project", auto: true, maxRecordChars, maxRecallResults, ...(semantic ? { retrieval } : {}) })!;
    const store = await MemoryScopeStore.open(root, memory, "alpha");
    const events: OmegaAgentEvent[] = [];
    const options = { auto: true, memory, gate: memory.gate, scopeStore: store, sessionId: "alpha",
      emit: (event: OmegaAgentEvent) => { events.push(event); } };
    return { memory, store, events, options };
  };
  return { root, ids, reader };
}

function distractors(count: number, long = false) {
  return Array.from({ length: count }, (_, i) => ({ content: `Orchids ${i} flourish beside rivers. ${long ? "orchid ".repeat(500) : ""}` }));
}

describe("automatic retrieval admits full records before projection (audit C-5)", () => {
  it("C5-R7: admits a shared term beyond maxRecordChars with the exact keyword-only prefix", async () => {
    const note = "orchid ".repeat(12) + "deploy Friday.", query = "deploy";
    const f = await fixture([{ content: note }]);
    const plain = await f.reader(false, 50), semantic = await f.reader(true, 50);
    const expected = block(note.slice(0, 50), query);
    const recall = vi.spyOn(plain.store, "recall");
    expect(await autoRecall(query, plain.options)).toBe(expected);
    expect(recall.mock.calls).toEqual([[query, 3, 50, true]]);
    expect(await autoRecall(query, semantic.options)).toBe(expected);
    expect(semantic.events).toEqual([expect.objectContaining({ ids: f.ids })]);
  });

  it("C5-R8: admits a tag-only match with and without retrieval", async () => {
    const note = "Use pnpm, not npm", query = "fix the build";
    const f = await fixture([{ content: note, tags: ["build"] }]);
    const plain = await f.reader(false), semantic = await f.reader(true);
    expect(await autoRecall(query, plain.options)).toBe(block(note, query));
    expect(await autoRecall(query, semantic.options)).toBe(block(note, query));
    expect(semantic.events).toEqual([expect.objectContaining({ ids: f.ids })]);
  });

  it("C5-R9: refills three rejected cosine winners from the bounded candidate window", async () => {
    const f = await fixture([{ content: relevant }, ...distractors(3)]), semantic = await f.reader(true);
    const first = await semantic.store.recall(recallQuery(task), 3, 2_000, true);
    expect(new Set(first.map((row) => row.id))).toEqual(new Set(f.ids.slice(1)));
    expect((await semantic.store.recall(recallQuery(task), 10, 2_000, true)).map((row) => row.id)).toContain(f.ids[0]);
    expect(await autoRecall(task, semantic.options)).toBe(block(relevant, task));
    expect(semantic.events).toEqual([expect.objectContaining({ ids: [f.ids[0]] })]);
    // maxRecallResults limits admitted notes, not the candidate window.
    const one = await f.reader(true, 2_000, 1);
    expect(await autoRecall(task, one.options)).toBe(block(relevant, task));
  });

  it("C5-R10: a mid-word cut cannot invent a shared token for a semantic-only note", async () => {
    const note = "orchid ".repeat(7) + "deployment is Friday.", query = "deploy";
    const f = await fixture([{ content: note }]), semantic = await f.reader(true, 55), plain = await f.reader(false, 55);
    expect((await semantic.store.recall(query, 3, 55, true))[0]!.content).toBe("orchid ".repeat(7) + "deploy");
    expect(await autoRecall(query, plain.options)).toBe(query);
    expect(await autoRecall(query, semantic.options)).toBe(query);
    expect(semantic.events).toEqual([expect.objectContaining({ ids: [] })]);
  });

  it("C5-R11: rejected full records cannot exhaust the 8000-character projection budget", async () => {
    const f = await fixture([{ content: relevant }, ...distractors(3, true)]), semantic = await f.reader(true, 4_000);
    // The old shared projection exhausts its budget before reaching the matching fourth record.
    expect((await semantic.store.recall(recallQuery(task), 10, 4_000, true)).map((row) => row.id)).not.toContain(f.ids[0]);
    expect(await autoRecall(task, semantic.options)).toBe(block(relevant, task));
    expect(semantic.events).toEqual([expect.objectContaining({ ids: [f.ids[0]] })]);
  });

  it("C5-R12: caps the candidate read at ten, even when an eleventh record would match", async () => {
    const f = await fixture([{ content: relevant }, ...distractors(10)]), semantic = await f.reader(true, 2_000, 1);
    const recall = vi.spyOn(semantic.store, "recall");
    expect(await autoRecall(task, semantic.options)).toBe(task);
    expect(recall).toHaveBeenCalledTimes(1);
    expect(recall.mock.calls[0]![1]).toBe(10);
    expect(semantic.events).toEqual([expect.objectContaining({ ids: [] })]);
  });

  it("C5-R13: explicit memory_recall retains its exact projection and response keys", async () => {
    const note = "orchid ".repeat(12) + "deploy Friday.", query = "deploy";
    const f = await fixture([{ content: note, tags: ["build"] }]), semantic = await f.reader(true, 50);
    const expectedRows = await semantic.store.recall(query, 3, 50, true);
    expect(Object.keys(expectedRows[0]!)).toEqual(["id", "content", "recordedBy", "recordedAt", "omegaAgents"]);
    expect(expectedRows[0]!.content).toBe(note.slice(0, 50));
    const tool = memoryTools({ memory: semantic.memory, workspaceRoot: f.root, sessionId: "alpha", emit: () => {},
      scopeStore: async () => semantic.store, writes: new MemoryWriteLedger() }, true).find((entry) => entry.name === "memory_recall")!;
    const output = await tool.execute({ query, limit: 3 }, {} as ToolExecutionContext);
    expect(JSON.stringify(output)).toBe(JSON.stringify({ scope: "project", results: expectedRows }));
  });
});
