import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import {
  DEFAULT_MEMORY_REPLY_ANCHORS,
  DEFAULT_MEMORY_REPLY_PROMOTION,
  classifyMemoryDialogueSurface,
  promoteReplyRanking,
  nominateMemoryDialogueGroups
} from "./memory-reply-promotion.js";
import type { MemoryRecord } from "./types.js";

type MemoryRecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

// The legacy helper above remains a permutation. Only this separate, caller-admitted seam fetches.
describe("source-qualified reply nomination", () => {
  it("leaves legacy records alone and never turns missing order into insertion adjacency", () => {
    const record = (id: string, content: string, metadata?: MemoryRecord["metadata"]): MemoryRecord => ({
      id, content, scope: "workspace", workspaceId: "w", tags: [], importance: 0.5,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      ...(metadata === undefined ? {} : { metadata })
    });
    const ask = record("q", "Ada: Destination?");
    const reply = record("a", "Bora: Reykjavik.");
    expect(nominateMemoryDialogueGroups([{ record: ask, score: 1 }], [ask, reply])).toEqual([{ record: ask, score: 1 }]);
    const partial = record("q", "Ada: Destination?", { source: { conversationId: "c", sessionId: "s" } });
    expect(nominateMemoryDialogueGroups([{ record: partial, score: 1 }], [partial, reply])).toEqual([{ record: partial, score: 1 }]);
  });
});

/**
 * REPLY PROMOTION — the tests that decide whether an ASK may carry the record that ANSWERS it.
 *
 * Two blocks on the same split as join completion's tests: the ALGEBRA on the pure function, where
 * the permutation and the rank-1 property can be asserted exactly, and the WIRING through the real
 * store, because the adjacency this law consults (insertion order + `sessionId`) is a property of
 * the wiring and a law that is correct in isolation and wired to the wrong successor is
 * indistinguishable from one that promotes at random.
 */

const candidate = (id: string, content: string) => ({ id, content });

describe("classifyMemoryDialogueSurface", () => {
  it("reads a speaker label and the interrogative mark", () => {
    const surface = classifyMemoryDialogueSurface("Melanie: What kind of counseling do you want to pursue?");
    expect(surface.speaker).toBe("Melanie");
    expect(surface.ask).toBe(true);
  });

  it("does not read a URL scheme as a speaker", () => {
    const surface = classifyMemoryDialogueSurface("https://example.com/a?b=c");
    expect(surface.speaker).toBeUndefined();
    // The interrogative mark is read off the whole body when no label is present; a bare URL is an
    // honest false positive the ASK gate tolerates, because a promotion additionally requires the
    // reply to be an admitted candidate.
    expect(surface.ask).toBe(true);
  });

  it("classifies a statement as not-an-ask", () => {
    expect(classifyMemoryDialogueSurface("Caroline: I'm thinking of working with trans people.").ask).toBe(false);
  });
});

describe("promoteReplyRanking: the algebra", () => {
  const ask = candidate("q", "Melanie: What did you take away from the workshop?");
  const reply = candidate("r", "Caroline: That self-care is not selfish.");
  const fillerA = candidate("f1", "Melanie: The workshop ran long.");
  const fillerB = candidate("f2", "Melanie: I took the bus away from the workshop.");
  const successor = (map: Record<string, string>) => (id: string) => map[id];

  it("splices the adjacent reply immediately behind the leading ASK, leaving rank 1 untouched", () => {
    const { ordered, promotions } = promoteReplyRanking([ask, fillerA, fillerB, reply], successor({ q: "r" }));
    expect(ordered.map((entry) => entry.id)).toEqual(["q", "r", "f1", "f2"]);
    expect(promotions.get("r")).toEqual({ completes: "q" });
    expect(promotions.size).toBe(1);
  });

  it("is a permutation — nothing introduced, nothing dropped, no duplicates", () => {
    const input = [ask, fillerA, fillerB, reply];
    const { ordered } = promoteReplyRanking(input, successor({ q: "r" }));
    expect([...ordered.map((entry) => entry.id)].sort()).toEqual(["f1", "f2", "q", "r"]);
  });

  it("refuses an anchor that is not an ASK", () => {
    const { ordered, promotions } = promoteReplyRanking([fillerA, ask, reply], successor({ f1: "r" }));
    expect(ordered.map((entry) => entry.id)).toEqual(["f1", "q", "r"]);
    expect(promotions.size).toBe(0);
  });

  it("refuses a successor that is not in the candidate set — a promotion cannot widen a read", () => {
    const { ordered, promotions } = promoteReplyRanking([ask, fillerA], successor({ q: "not-admitted" }));
    expect(ordered.map((entry) => entry.id)).toEqual(["q", "f1"]);
    expect(promotions.size).toBe(0);
  });

  it("promotes from arbitrary depth — the reply is found by identity, not by score", () => {
    const deep = [ask, fillerA, fillerB, candidate("f3", "x"), candidate("f4", "y"), reply];
    const { ordered } = promoteReplyRanking(deep, successor({ q: "r" }));
    expect(ordered[1]?.id).toBe("r");
  });

  it("honours the anchor budget", () => {
    const secondAsk = candidate("q2", "Joanna: Where did you two meet?");
    const secondReply = candidate("r2", "Nate: At the shelter.");
    const both = [ask, secondAsk, reply, secondReply];
    const one = promoteReplyRanking(both, successor({ q: "r", q2: "r2" }), { anchors: 1 });
    expect(one.ordered.map((entry) => entry.id)).toEqual(["q", "r", "q2", "r2"]);
    expect(one.promotions.size).toBe(1);
    const two = promoteReplyRanking(both, successor({ q: "r", q2: "r2" }), { anchors: 2 });
    expect(two.promotions.size).toBe(2);
  });

  it("under requireSpeakerChange, refuses a same-speaker successor and an unlabelled one", () => {
    const sameSpeaker = candidate("r", "Melanie: I also loved the workshop.");
    const refused = promoteReplyRanking([ask, sameSpeaker], successor({ q: "r" }), { requireSpeakerChange: true });
    expect(refused.promotions.size).toBe(0);
    const unlabelled = promoteReplyRanking([ask, candidate("r", "no label here")], successor({ q: "r" }), {
      requireSpeakerChange: true
    });
    expect(unlabelled.promotions.size).toBe(0);
    const changed = promoteReplyRanking([ask, reply], successor({ q: "r" }), { requireSpeakerChange: true });
    expect(changed.promotions.get("r")).toEqual({ completes: "q" });
  });

  it("ships off, with the anchor budget the measured defect names", () => {
    expect(DEFAULT_MEMORY_REPLY_PROMOTION).toBe(false);
    expect(DEFAULT_MEMORY_REPLY_ANCHORS).toBeGreaterThan(0);
  });
});

describe("promoteReplyRanking: the wiring", () => {
  const put = (content: string, sessionId?: string): MemoryRecordInput => ({
    scope: "workspace",
    workspaceId: "w",
    content,
    tags: [],
    importance: 0.5,
    ...(sessionId !== undefined ? { sessionId } : {})
  });
  const query = (text: string, retrieval: Record<string, unknown>) => ({
    scopes: ["workspace" as const],
    workspaceId: "w",
    text,
    retrieval
  });

  /**
   * The measured shape, in miniature: the query paraphrases the turn that ASKS, so the ask out-scores
   * the reply on lexical mass, and the reply that actually answers sits below the fillers.
   */
  const seed = async (store: InMemoryMemoryStore) => {
    await store.put(put("Melanie: What kind of counseling and mental health services do you want to pursue?"));
    await store.put(put("Caroline: I'm thinking of counseling trans people seeking gender-affirming care."));
    await store.put(put("Melanie: Counseling services of any kind sound rewarding, what a pursuit."));
    await store.put(put("Melanie: What kind of mental health services exist? Counseling is one kind."));
  };
  const ask = "What kind of counseling and mental health services does she want to pursue?";

  it("promotes the adjacent reply to rank 2 when the top result is an ASK, and stamps why", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store);
    const off = await store.search(query(ask, { mode: "hybrid" }));
    expect(off[0]?.record.content).toContain("Melanie: What kind of counseling");
    const offReplyRank = off.findIndex((result) => result.record.content.includes("Caroline:"));
    expect(offReplyRank).toBeGreaterThan(1);
    const on = await store.search(query(ask, { mode: "hybrid", replyPromotion: true }));
    expect(on[0]?.record.id).toBe(off[0]?.record.id);
    expect(on[1]?.record.content).toContain("Caroline:");
    expect(on[1]?.reply).toEqual({ completes: off[0]?.record.id });
    expect(on[0]?.reply).toBeUndefined();
  });

  it("is score-neutral when off — `false` and absent produce the identical order", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store);
    const absent = await store.search(query(ask, { mode: "hybrid" }));
    const explicit = await store.search(query(ask, { mode: "hybrid", replyPromotion: false }));
    expect(explicit.map((result) => result.record.id)).toEqual(absent.map((result) => result.record.id));
    expect(explicit.every((result) => result.reply === undefined)).toBe(true);
  });

  it("refuses to cross a sessionId boundary — the next session's first turn is not a reply", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("Melanie: What kind of counseling and mental health services do you want to pursue?", "s1"));
    await store.put(put("Caroline: I'm thinking of counseling trans people seeking gender-affirming care.", "s2"));
    await store.put(put("Melanie: Counseling services of any kind sound rewarding, what a pursuit.", "s2"));
    const on = await store.search(query(ask, { mode: "hybrid", replyPromotion: true }));
    expect(on[0]?.record.content).toContain("Melanie: What kind of counseling");
    expect(on.every((result) => result.reply === undefined)).toBe(true);
  });

  it("promotes within a session — same construction, one shared sessionId", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("Melanie: What kind of counseling and mental health services do you want to pursue?", "s1"));
    await store.put(put("Caroline: I'm thinking of counseling trans people seeking gender-affirming care.", "s1"));
    await store.put(put("Melanie: Counseling services of any kind sound rewarding, what a pursuit.", "s1"));
    await store.put(put("Melanie: What kind of mental health services exist? Counseling is one kind.", "s1"));
    const on = await store.search(query(ask, { mode: "hybrid", replyPromotion: true }));
    expect(on[1]?.record.content).toContain("Caroline:");
    expect(on[1]?.reply).toEqual({ completes: on[0]?.record.id });
  });

  it("is ignored by mode: 'exact' — literal lookup stays literal", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store);
    const results = await store.search(
      query("What kind of counseling and mental health services do you want to pursue?", {
        mode: "exact",
        replyPromotion: true
      })
    );
    expect(results.every((result) => result.reply === undefined)).toBe(true);
  });
});
