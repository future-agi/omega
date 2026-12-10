import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

// Pins the documented bound: past recallCandidateLimit (default 2000) a search scores, and the session-summary
// index sees, only the bounded recall pool. A stream outside the pool gets no recap row, and the "opening" of a
// stream is its earliest pooled turn, not its turn 0. recallCandidateLimit: null lifts the bound.
const recap = "What did we talk about?";

async function seed(store: InMemoryMemoryStore) {
  const put = (session: string, turnIndex: number, importance: number): Promise<MemoryRecord> => {
    const content = `${session} item ${turnIndex} settled.`;
    return store.put({ scope: "user", ownerId: "ari", kind: "episodic", tags: [], importance, content,
      metadata: { source: { version: "conversation-raw/v1", conversationId: session, sessionId: session, turnIndex,
        turnId: `${session}:${turnIndex}`, speaker: "ari", role: "user", timestamp: `2026-01-02T10:0${turnIndex}:00.000Z`,
        coordinateSystem: "stored-record", originalSpan: { start: 0, end: content.length }, participants: [] } } });
  };
  const old: MemoryRecord[] = [];
  for (let turn = 0; turn < 3; turn += 1) old.push(await put("archive", turn, 0.1));
  const recent: MemoryRecord[] = [];
  // The opening turns are the least important and the least recent of this stream.
  for (let turn = 0; turn < 8; turn += 1) recent.push(await put("current", turn, turn < 4 ? 0.1 : 0.9));
  return { old, recent };
}

const ids = async (store: InMemoryMemoryStore) => (await store.search({ text: recap, scopes: ["user"], ownerId: "ari", limit: 10,
  retrieval: { mode: "keyword", sessionSummaries: true } })).map((row) => row.record.id);

describe("session summaries read the bounded recall pool", () => {
  it("past recallCandidateLimit, an unpooled stream is absent and the opening is the earliest pooled turn", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, recallCandidateLimit: 4 });
    const { old, recent } = await seed(store);
    const served = await ids(store);
    expect(store.lastRecallPool()).toEqual({ admitted: 11, scored: 4 });
    for (const record of old) expect(served).not.toContain(record.id);
    expect(served).not.toContain(recent[0]!.id);
    expect(served).toEqual([recent[4]!.id, recent[7]!.id]);
  });

  it("with the bound off, every stream's turn 0 and last turn are offered", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, recallCandidateLimit: null });
    const { old, recent } = await seed(store);
    expect(new Set(await ids(store))).toEqual(new Set([old[0]!.id, old[2]!.id, recent[0]!.id, recent[7]!.id]));
  });
});
