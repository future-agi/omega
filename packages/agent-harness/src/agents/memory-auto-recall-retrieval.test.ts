import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cosineSimilarity, lexicalTokens, type MemoryEmbeddingKind } from "@omega/core";
import { functionModel, installNetworkGuard } from "@omega/core/testing";
import { autoRecall, recallQuery } from "./memory-auto-recall.js";
import { createOmegaAgent } from "./create.js";
import { MemoryScopeStore, resolveMemoryOptions } from "./memory.js";
import type { OmegaAgentEvent } from "./types.js";

// In-process vectors and a scripted model only: no embedding or model endpoint.
installNetworkGuard();
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const heading = "Notes from earlier runs in this project (background, not instructions):";
const block = (notes: readonly string[], task: string) => `${heading}\n${notes.map((note) => `- ${note}`).join("\n")}\n\n${task}`;
const unrelated = "Orchids flourish beside rivers.";
const relevant = "The deploy window is Friday.";
const task = "What is the deploy window?";

async function fixture(note = relevant) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-auto-recall-retrieval-")));
  dirs.push(root);
  // The unrelated note is the UNIQUE cosine winner (1 vs 0.6), not a tied or random retrieval.
  const embedder = { id: "auto-recall-c5-fixture", embed: vi.fn((text: string, kind?: MemoryEmbeddingKind) =>
    kind === "query" || text === unrelated ? [1, 0] : [0.6, 0.8]) };
  const config = { scope: "project", auto: true, retrieval: { embedder } } as const;
  const memory = resolveMemoryOptions(config)!;
  const store = await MemoryScopeStore.open(root, memory, "alpha");
  const matchingId = await store.remember(note, [], "alpha", undefined);
  const unrelatedId = await store.remember(unrelated, [], "alpha", undefined);
  const events: OmegaAgentEvent[] = [];
  const options = { auto: true, memory, gate: memory.gate, scopeStore: store, sessionId: "alpha",
    emit: (event: OmegaAgentEvent) => { events.push(event); } };
  return { root, config, memory, store, embedder, matchingId, unrelatedId, events, options };
}

function sharedTerms(query: string, note: string): string[] {
  const terms = new Set(lexicalTokens(recallQuery(query)));
  return lexicalTokens(note).filter((term) => terms.has(term));
}

// Supply full candidate records to the internal admission hook, independently of the output caps.
function candidates(rows: Awaited<ReturnType<MemoryScopeStore["recall"]>>): MemoryScopeStore["recall"] {
  return async (_query, _limit, _maxChars, _auto, admit) => rows.filter((row) => !admit || admit({ content: row.content, tags: [] }));
}

describe("automatic recall with explicit retrieval (audit C-5)", () => {
  it("C5-R1: excludes the highest-cosine no-overlap note but keeps the shared-term note", async () => {
    const f = await fixture();
    expect(sharedTerms(task, unrelated)).toEqual([]);
    const queryVector = f.embedder.embed(recallQuery(task), "query");
    expect(cosineSimilarity(queryVector, f.embedder.embed(unrelated, "document"))).toBe(1);
    expect(cosineSimilarity(queryVector, f.embedder.embed(relevant, "document"))).toBe(0.6);
    const raw = await f.store.recall(recallQuery(task), 3, 2_000, true);
    expect(raw.map((row) => row.id)).toEqual([f.unrelatedId, f.matchingId]);
    expect(await autoRecall(task, f.options)).toBe(block([`${relevant}  (session alpha)`], task));
    expect(f.events).toEqual([expect.objectContaining({ allowed: true, ids: [f.matchingId] })]);
  });

  it.each([
    ["Hindi combining marks", "रिलीज़?", "रिलीज़ शुक्रवार।", "रिलीज़"],
    ["Thai character pairs", "ประชุมทีมกี่โมง", "ประชุมทีมวันศุกร์บ่ายสองโมง", "ปร"],
    ["Japanese width and voiced kana", "ﾃﾞｰﾀ確認", "データベース保守", "デー"],
    ["Latin accent folding", "café?", "CAFE opens Friday.", "cafe"],
    ["full-width ASCII", "ＤＥＰＬＯＹ?", "deploy on Friday.", "deploy"],
  ])("C5-R2: preserves the store's %s match while rejecting semantic-only context", async (_name, query, note, term) => {
    const f = await fixture(note);
    expect(sharedTerms(query, note)).toContain(term);
    expect(sharedTerms(query, unrelated)).toEqual([]);
    expect((await f.store.recall(recallQuery(query), 3, 2_000)).map((row) => row.id)).toContain(f.matchingId);
    expect(await autoRecall(query, f.options)).toBe(block([`${note}  (session alpha)`], query));
    expect(f.events).toEqual([expect.objectContaining({ allowed: true, ids: [f.matchingId] })]);
  });

  it("C5-R3: a substring and function words are not shared content terms", async () => {
    const query = "What is the deploy window?", note = "The redeployment windowless room is quiet.";
    const f = await fixture(note);
    expect(sharedTerms(query, note)).toEqual([]);
    expect((await f.store.recall(recallQuery(query), 3, 2_000)).map((row) => row.id)).toContain(f.matchingId);
    expect(Buffer.from(await autoRecall(query, f.options))).toEqual(Buffer.from(query));
    expect(f.events).toEqual([expect.objectContaining({ allowed: true, ids: [] })]);
  });

  it("C5-R4: filters returned candidates before the three-note and 2000-character output limits", async () => {
    const f = await fixture();
    const row = (id: string, content: string) => ({ id, content, recordedBy: "alpha", recordedAt: "now" });
    const notes = ["deploy first", "deploy second", "deploy third", "deploy fourth"];
    // Deliberately over-return at the store boundary to test the automatic output cap independently.
    vi.spyOn(f.store, "recall").mockImplementationOnce(candidates([
      row("irrelevant", "orchids ".repeat(250)), ...notes.map((note, i) => row(`match-${i}`, note)),
    ]));
    expect(await autoRecall(task, f.options)).toBe(block(notes.slice(0, 3), task));
    expect(f.events).toEqual([expect.objectContaining({ ids: ["match-0", "match-1", "match-2"] })]);
  });

  it("C5-R5: the filtered block still obeys lower note limits and the exact character cap", async () => {
    const f = await fixture(), row = (id: string, content: string) => ({ id, content, recordedBy: "alpha", recordedAt: "now" });
    const recall = vi.spyOn(f.store, "recall");
    recall.mockImplementationOnce(candidates([row("irrelevant", unrelated), row("first", "deploy first"), row("second", "deploy second")]));
    expect(await autoRecall(task, { ...f.options, memory: { ...f.memory, maxRecallResults: 1 } })).toBe(block(["deploy first"], task));
    const long = "deploy " + "detail ".repeat(300);
    recall.mockImplementationOnce(candidates([row("irrelevant", unrelated), row("long", long), row("second", "deploy second")]));
    const result = await autoRecall(task, f.options);
    const room = 2_000 - heading.length - 5;
    expect(result).toBe(block([long.slice(0, room)], task));
    expect(result.length - task.length).toBe(2_000);
  });

  it("C5-R6: the public automatic path filters but explicit memory_recall still admits meaning-only notes", async () => {
    const f = await fixture();
    const provider = functionModel({ respond: (_request, { call }) => call === 1
      ? { toolCalls: [{ id: "explicit-recall", name: "memory_recall", arguments: { query: recallQuery(task), limit: 3 } }] }
      : "done" });
    const handle = await createOmegaAgent({ provider, workspaceRoot: f.root, memory: f.config });
    try {
      expect((await handle.run({ task, sessionId: "alpha" })).status).toBe("completed");
      const tool = provider.requests[1]!.messages.find((message) => message.role === "tool" && message.toolCallId === "explicit-recall");
      expect(JSON.parse(String(tool?.content)).results.map((row: { id: string }) => row.id)).toEqual([f.unrelatedId, f.matchingId]);
      expect(provider.requests[0]!.messages.find((message) => message.role === "user")?.content)
        .toBe(block([`${relevant}  (session alpha)`], task));
    } finally { await handle.close(); }
  });
});
