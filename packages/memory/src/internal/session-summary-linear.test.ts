import { describe, expect, it } from "vitest";

import { Mem0Memory } from "../compat/mem0.js";
import { DEFAULT_RECALL_RETRIEVAL } from "../default-recall-retrieval.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryRetrievalPolicy } from "../types.js";
import { sessionSummaryIndex } from "./session-summary.js";

// The recap matcher runs on every non-exact, minScore <= 0 query while sessionSummaries is on (the default), so its cost
// must stay linear in the query length. Evidence class: deterministic synthetic fixtures; wall-clock bounds are loose.

const N = 100_000;
const ADVERSARIAL: ReadonlyArray<readonly [string, string]> = [
  ["a punctuation run then one letter", "?".repeat(N) + "x"],
  ["a punctuation run then letters", "?".repeat(N) + "abc"],
  ["a mixed ?!. run then letters", "?!.".repeat(N / 3) + "recap"]
];
// 2x the sessionSummaries:false path (the K-equivalent path) plus absolute slack for a loaded machine.
const SLACK_MS = 300;

async function store(): Promise<InMemoryMemoryStore> {
  const memory = new InMemoryMemoryStore({ embedder: null });
  for (let turnIndex = 0; turnIndex < 4; turnIndex += 1) {
    await memory.put({ scope: "workspace", workspaceId: "w", kind: "episodic", content: `Turn ${turnIndex} about the kiln glaze.`,
      tags: [], importance: 0, metadata: { source: { conversationId: "c", sessionId: "s", turnIndex, turnId: `s-${turnIndex}`,
        speaker: "Ada", timestamp: "2026-01-01T00:00:00Z" } } });
  }
  return memory;
}

async function elapsed(run: () => Promise<unknown>, runs = 1): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    await run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe("session-summary recap matcher is linear in the query length", () => {
  for (const [name, text] of ADVERSARIAL) {
    for (const [policy, retrieval] of [
      ["sessionSummaries: true", { mode: "hybrid", sessionSummaries: true }],
      ["DEFAULT_RECALL_RETRIEVAL", { ...DEFAULT_RECALL_RETRIEVAL }]
    ] as const) {
      it(`store.search, ${policy}: ${name} stays within 2x of the opt-out path`, async () => {
        const memory = await store();
        const search = (policyRetrieval: MemoryRetrievalPolicy) =>
          memory.search({ text, scopes: ["workspace"], workspaceId: "w", retrieval: policyRetrieval });
        const off = await elapsed(() => search({ ...retrieval, sessionSummaries: false }), 3);
        const on = await elapsed(() => search({ ...retrieval }));
        expect(on).toBeLessThanOrEqual(2 * off + SLACK_MS);
      }, 120_000);
    }

    it(`Mem0Memory.search: ${name} stays within 2x of an equal-length query without a punctuation run`, async () => {
      const memory = await store();
      const client = new Mem0Memory(memory);
      await client.add("tea notes", { user_id: "alice" });
      const plain = await elapsed(() => client.search("a".repeat(text.length), { user_id: "alice" }), 3);
      const adversarial = await elapsed(() => client.search(text, { user_id: "alice" }));
      expect(adversarial).toBeLessThanOrEqual(2 * plain + SLACK_MS);
    }, 120_000);
  }

  it("the matcher alone declines a 100k adversarial query in well under a second", () => {
    for (const [, text] of ADVERSARIAL) {
      const started = performance.now();
      expect(sessionSummaryIndex(text)).toBeUndefined();
      expect(sessionSummaryIndex(text, "session")).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(250);
    }
  }, 120_000);

  it("declines a recap phrase padded past the length bound, and keeps a short trailing punctuation run", () => {
    expect(sessionSummaryIndex("What did we talk about" + "?".repeat(400))).toBeUndefined();
    expect(sessionSummaryIndex("x".repeat(400) + " What did we talk about?")).toBeUndefined();
    expect(sessionSummaryIndex("What did we talk about" + "?!.".repeat(20))).toBeDefined();
    expect(sessionSummaryIndex("  What did we talk about ?!  ")).toBeDefined();
  });
});

const ACCEPTED = [
  "What did we discuss?",
  "What did we talk about?",
  "What did we cover?",
  "What have we discussed?",
  "What have we talked about overall?",
  "What have we covered.",
  "Summarize our conversation",
  "Summarise our conversations overall!",
  "Please summarize our chats.",
  "Recap our discussion",
  "please recap our sessions",
  "Summarize the conversations?",
  "Recap of our conversations",
  "Summary of our chats",
  "Overview of our discussions",
  "Give me a recap of our sessions",
  "Give me a summary of our conversation.",
  "give me an overview of our chats!"
] as const;
const SINGULAR = [
  "Recap this session",
  "Summarize the conversation",
  "Give me a summary of this chat",
  "Please summarise our discussion overall"
] as const;
const NEAR_MISS = [
  "What did we discuss about the kiln?",
  "What did we talk about yesterday?",
  "What did Ada say?",
  "Summarize the glaze recipe",
  "Recap our discussion of cobalt",
  "When did we discuss the budget?",
  "What did we decide?",
  "Give me a recap",
  "summary",
  "What did we talk about? And the kiln?",
  "Tell me what we discussed and why",
  "",
  "???"
] as const;

describe("session-summary recap phrasing table", () => {
  it.each(ACCEPTED)("accepts the topic-free recap %j", (text) => {
    expect(ACCEPTED).toHaveLength(18);
    expect(sessionSummaryIndex(text, "session")).toBeDefined();
  });

  it.each(SINGULAR)("accepts the singular recap %j only with a session id", (text) => {
    expect(sessionSummaryIndex(text, "session")).toBeDefined();
    expect(sessionSummaryIndex(text)).toBeUndefined();
  });

  it.each(NEAR_MISS)("rejects the point question or near miss %j", (text) => {
    expect(sessionSummaryIndex(text, "session")).toBeUndefined();
    expect(sessionSummaryIndex(text)).toBeUndefined();
  });
});
