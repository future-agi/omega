import { describe, expect, it } from "vitest";
import { estimateContextTokens } from "./context-budget.js";
import { DROPPED_DIGEST_METADATA_KEY } from "./context-dropped-digest.js";
import { ContextViewWindow } from "./context-view-window.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import type { Message } from "./types.js";

/** A turn the way the runtime records one: the assistant's call, then its result (~1k tokens each). */
function turn(i: number): Message[] {
  return [
    { role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read", arguments: { path: `doc-${i}.txt` } }] },
    { role: "tool", name: "read", toolCallId: `c${i}`, content: `doc ${i} ${"word ".repeat(800)}` }
  ];
}

function transcript(turns: number): Message[] {
  return [{ role: "user", content: "Write the memo from the documents." }, ...Array.from({ length: turns }, (_, i) => turn(i)).flat()];
}

/** One step that reads `count` documents in parallel, ~`tokens` tokens each: the call, then one result per document. */
function parallelReads(i: number, count: number, tokens: number): Message[] {
  const ids = Array.from({ length: count }, (_, k) => `p${i}-${k}`);
  return [
    { role: "assistant", content: "", toolCalls: ids.map((id, k) => ({ id, name: "read", arguments: { path: `big-${i}-${k}.md` } })) },
    ...ids.map((id): Message => ({ role: "tool", name: "read", toolCallId: id, content: "word ".repeat((tokens * 4) / 5) }))
  ];
}

/**
 * A run's transcript as Ollama's adapter records it: the first call of every turn is named `ollama_call_0` and carries
 * no text, so one run's calls look like another's except for their arguments. Each turn writes `/data/<owner>/file-<i>.md`
 * with `words` words (about 1.3 tokens each).
 */
function ollamaTranscript(owner: string, turns: number, words: number): Message[] {
  return [
    { role: "user", content: `Write the files for ${owner}.` },
    ...Array.from({ length: turns }, (_, i): Message[] => [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "ollama_call_0", name: "file_write", arguments: { path: `/data/${owner}/file-${i}.md`, content: "word ".repeat(words) } }]
      },
      { role: "tool", name: "file_write", toolCallId: "ollama_call_0", content: "ok" }
    ]).flat()
  ];
}

const text = (message: Message | undefined): string => JSON.stringify(message ?? null);

describe("ContextViewWindow", () => {
  it("shows everything while it fits, then drops the oldest down to half the budget, never to just keepRecent", () => {
    const window = new ContextViewWindow();
    const budget = 20_000;
    const small = transcript(5);
    expect(window.view(small, budget, 4)).toBe(small);

    const big = transcript(30); // ~30k tokens, over budget
    const view = window.view(big, budget, 4);
    expect(estimateContextTokens(view)).toBeLessThanOrEqual(budget / 2);
    expect(estimateContextTokens(view)).toBeGreaterThan(budget / 2 - 2_000);
    expect(view.length).toBeGreaterThan(4);
    expect(view.at(-1)).toBe(big.at(-1));
    expect(view[0]!.role).toBe("assistant"); // a whole tool unit, not an orphaned result
  });

  it("keeps the same first message while the transcript grows, until the view outgrows the budget again", () => {
    const window = new ContextViewWindow();
    const budget = 20_000;
    let messages = transcript(30);
    const first = window.view(messages, budget, 4)[0];
    const starts: Message[] = [];
    for (let i = 30; i < 38; i += 1) {
      messages = [...messages, ...turn(i)];
      const view = window.view(messages.map((m) => ({ ...m })), budget, 4); // rebuilt objects, as the runtime may pass
      starts.push(view[0]!);
      expect(estimateContextTokens(view)).toBeLessThanOrEqual(budget);
    }
    // The first eight turns after the drop fit in the other half of the budget, so the start does not move.
    const stable = starts.filter((m) => m.toolCalls?.[0]?.id === first!.toolCalls?.[0]?.id).length;
    expect(stable).toBeGreaterThanOrEqual(8);

    messages = [...messages, ...Array.from({ length: 6 }, (_, k) => turn(40 + k)).flat()];
    const moved = window.view(messages, budget, 4);
    expect(moved[0]!.toolCalls?.[0]?.id).not.toBe(first!.toolCalls?.[0]?.id);
    expect(estimateContextTokens(moved)).toBeLessThanOrEqual(budget / 2);
  });

  it("starts over when the transcript is rewritten, and keeps keepRecent even when they alone exceed the budget", () => {
    const window = new ContextViewWindow();
    window.view(transcript(30), 20_000, 4);
    const rewritten: Message[] = [{ role: "user", content: "fresh start brief" }, ...turn(99)];
    expect(window.view(rewritten, 20_000, 4)).toBe(rewritten);

    const huge: Message[] = [{ role: "user", content: "go" }, ...turn(1), ...turn(2)];
    const view = window.view(huge, 100, 2);
    expect(view.slice(-2)).toEqual(huge.slice(-2));
    expect(view[0]!.role).not.toBe("tool");
  });

  it("drops the step the cut falls in when its call would take the view past the budget, unless the kept tail reaches into it", () => {
    const budget = 20_000; // cut back to 10k: the cut falls on the step's last result, and with the step's call the view is over 20k
    const after = [10, 11, 12, 13].flatMap((i) => turn(i)); // ~4k
    const reads = new ContextViewWindow().view([...transcript(10), ...parallelReads(0, 5, 5_000), ...after], budget, 4);
    expect(estimateContextTokens(reads)).toBeLessThanOrEqual(budget); // the working set cuts a view over it to keepRecent
    expect(reads).toEqual(after);

    // One call whose arguments take most of the budget is such a step too.
    const write: Message[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "w", name: "file_write", arguments: { path: "memo.md", content: "x".repeat(72_000) } }] },
      { role: "tool", name: "file_write", toolCallId: "w", content: "ok" }
    ];
    expect(new ContextViewWindow().view([...transcript(10), ...write, ...after], budget, 4)).toEqual(after);

    // The last keepRecent messages stay whatever they cost, so a step they reach into stays whole.
    const tail = [...transcript(10), ...parallelReads(1, 6, 5_000), ...turn(20)];
    expect(new ContextViewWindow().view(tail, budget, 4)).toEqual(tail.slice(-9)); // the call, its six results, one turn
  });

  it("keeps the start once cut, even when the budget grows back, until the transcript outgrows the budget again", () => {
    const window = new ContextViewWindow();
    const messages = transcript(30); // ~30k tokens
    const cut = window.view(messages, 20_000, 4);
    const digest = window.digest;
    expect(cut.length).toBeLessThan(messages.length);
    // A larger budget holds the whole transcript, yet the view keeps its start, with the same digest object.
    expect(window.view(messages, 40_000, 4)).toEqual(cut);
    expect(window.digest).toBe(digest);
    expect(new ContextViewWindow().view(messages, 40_000, 4)).toBe(messages); // a window that never cut sends it all
  });

  it("gives each of two interleaved runs the view and digest a window of its own would, though their tool-call ids repeat", () => {
    // Alice's turns are ~1k tokens and Bob's ~0.8k, so they are cut at different messages. Before the window keyed its
    // starts by the messages they leave out, Bob took over Alice's start and her digest of /data/alice/ writes, because
    // his empty `ollama_call_0` call at that position looked the same as hers.
    const budget = 20_000;
    const shared = new ContextViewWindow();
    const own = { alice: new ContextViewWindow(), bob: new ContextViewWindow() };
    const words = { alice: 800, bob: 600 };
    let cuts = 0;
    for (let turns = 15; turns <= 45; turns += 1) {
      for (const owner of ["alice", "bob"] as const) {
        const messages = ollamaTranscript(owner, turns, words[owner]);
        const view = shared.view(messages, budget, 4);
        expect(view).toEqual(own[owner].view(messages, budget, 4));
        expect(text(shared.digest)).toBe(text(own[owner].digest));
        expect(text(shared.digest)).not.toContain(owner === "alice" ? "/data/bob/" : "/data/alice/");
        if (view.length < messages.length) cuts += 1;
      }
    }
    expect(cuts).toBeGreaterThan(40); // both runs spent most turns cut, so both kept a start
  });

  it("measures a run that follows another from its own top, though its tool-call ids repeat the other's", () => {
    const window = new ContextViewWindow();
    const alice = ollamaTranscript("alice", 30, 800); // ~30k tokens: cut at about message 41
    expect(window.view(alice, 20_000, 4).length).toBeLessThan(alice.length);
    expect(text(window.digest)).toContain("/data/alice/file-0.md");

    const bob = ollamaTranscript("bob", 25, 20); // 51 messages of ~1k tokens in all: they fit
    expect(window.view(bob, 20_000, 4)).toBe(bob);
    expect(window.digest).toBeUndefined();
  });

  it("remembers the 32 cuts it used last, and measures a transcript whose cut it forgot from its top again", () => {
    const budget = 2_000;
    const alice = (turns: number) => ollamaTranscript("alice", turns, 100); // ~130 tokens a turn
    const after = (others: number): readonly Message[] => {
      const window = new ContextViewWindow();
      window.view(alice(20), budget, 4);
      for (let k = 0; k < others; k += 1) window.view(ollamaTranscript(`run-${k}`, 20, 100), budget, 4);
      return window.view(alice(21), budget, 4);
    };
    const alone = new ContextViewWindow();
    alone.view(alice(20), budget, 4);
    const kept = alone.view(alice(21), budget, 4); // the start of the cut at 20 turns: the rest still fits
    const fresh = new ContextViewWindow().view(alice(21), budget, 4); // measured from the top: cut back to half again
    expect(kept.length).toBeGreaterThan(fresh.length);
    expect(after(31)).toEqual(kept);
    expect(after(32)).toEqual(fresh);
  });
});

describe("RuntimeContextManager.assemble with no relevance judge", () => {
  it("keeps half to all of the working-set budget once the transcript outgrows it, not just keepRecent messages", async () => {
    const manager = new RuntimeContextManager({
      thresholds: { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 },
      windowMax: 50_000 // budget: 0.6 of the window = 30k tokens
    });
    const anchor = { systemPrompt: "You are a careful agent.", goal: "Write the memo.", constraints: [] };
    const messages: Message[] = [{ role: "system", content: anchor.systemPrompt }, ...transcript(60)]; // ~60k tokens
    const first = await manager.assemble({ turn: 1, anchor, messages });
    expect(first.engaged).toBe(true); // the working-set path, not the fail-soft pass-through
    const body = first.turnMessages.filter((m) => m.role !== "system");
    expect(body.length).toBeGreaterThan(20); // the old fallback kept 4 (keepRecent) plus their tool unit
    expect(first.evictedCount).toBeGreaterThan(0);
    expect(first.estTokens).toBeLessThanOrEqual(30_000);

    const next = await manager.assemble({ turn: 2, anchor, messages: [...messages, ...turn(60)] });
    expect(next.turnMessages.filter((m) => m.role !== "system")[0]).toEqual(body[0]);
  });

  it("does not cut the turn to keepRecent messages when one step's parallel reads straddle the cut", async () => {
    // A full-profile budget: 0.6 of (a 180k window - 8k of instructions and tool schemas) = 103.2k, cut back to 51.6k.
    // 40 turns, five parallel 15k-token reads, 30 more turns: the cut falls on the last read, and with the reads' call
    // the view would be ~106k, which the working set would cut to its last keepRecent (4) messages.
    const manager = new RuntimeContextManager({
      thresholds: { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 },
      windowMax: 180_000
    });
    const anchor = { systemPrompt: "You are a careful agent.", goal: "Write the memo.", constraints: [] };
    let messages: Message[] = [
      { role: "system", content: anchor.systemPrompt },
      ...transcript(40),
      ...parallelReads(40, 5, 15_000),
      ...Array.from({ length: 30 }, (_, k) => turn(41 + k)).flat()
    ];
    const starts = new Set<Message>();
    for (let t = 1; t <= 5; t += 1) {
      const { turnMessages, estTokens } = await manager.assemble({ turn: t, anchor, messages, promptOverheadTokens: 8_000 });
      const sent = turnMessages.filter((m) => m.role === "assistant" || m.role === "tool");
      expect(sent.length).toBeGreaterThan(4);
      expect(estTokens).toBeLessThanOrEqual(103_200);
      // The reads left the view, so the digest of what it left out lists them.
      expect(turnMessages.some((m) => typeof m.content === "string" && m.content.includes("read big-40-4.md"))).toBe(true);
      starts.add(sent[0]!);
      messages = [...messages, ...turn(70 + t)];
    }
    expect(starts.size).toBe(1); // one start for all five turns, so the provider's prefix cache keeps hitting
  });

  // One manager passed to createOmega serves every run of the app, so it sees each run's transcript in turn.
  const thresholds = { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 };
  const runInput = (owner: string, turns: number, words: number) => {
    const anchor = { systemPrompt: "You write files.", goal: `Write the files for ${owner}.`, constraints: [] };
    const messages: Message[] = [{ role: "system", content: anchor.systemPrompt }, ...ollamaTranscript(owner, turns, words)];
    return { turn: turns, anchor, messages };
  };

  it("builds each of two interleaved runs' requests as a manager of its own would, though their tool-call ids repeat", async () => {
    const options = { thresholds, windowMax: 1_500 }; // a 900-token budget: Alice's turns are ~73 tokens, Bob's ~60
    const shared = new RuntimeContextManager(options);
    const own = { alice: new RuntimeContextManager(options), bob: new RuntimeContextManager(options) };
    const words = { alice: 40, bob: 30 };
    let cut = 0;
    for (let turns = 1; turns <= 30; turns += 1) {
      for (const owner of ["alice", "bob"] as const) {
        const input = runInput(owner, turns, words[owner]);
        const request = await shared.assemble(input);
        const alone = await own[owner].assemble(input);
        expect(request.turnMessages).toEqual(alone.turnMessages);
        expect(request.evictedCount).toBe(alone.evictedCount);
        expect(JSON.stringify(request.turnMessages)).not.toContain(owner === "alice" ? "/data/bob/" : "/data/alice/");
        if (request.evictedCount > 0) cut += 1;
      }
    }
    expect(cut).toBeGreaterThan(20);
  });

  it("sends a run that follows another everything that fits, with engageMinTokens set and tool-call ids that repeat", async () => {
    // engageMinTokens leaves Bob's first turns alone, so the window first sees his transcript when it is longer than the
    // start of Alice's last cut. His message there was an empty `ollama_call_0` call like hers, and he got her start.
    const options = { thresholds, windowMax: 1_500, engageMinTokens: 600 };
    const manager = new RuntimeContextManager(options);
    let alice: Awaited<ReturnType<RuntimeContextManager["assemble"]>> | undefined;
    for (let turns = 1; turns <= 13; turns += 1) alice = await manager.assemble(runInput("alice", turns, 40));
    expect(alice?.evictedCount).toBeGreaterThan(0); // Alice's run ends soon after its first cut
    let engaged = 0;
    for (let turns = 1; turns <= 15; turns += 1) {
      const input = runInput("bob", turns, 25);
      const request = await manager.assemble(input);
      expect(request.turnMessages).toEqual((await new RuntimeContextManager(options).assemble(input)).turnMessages);
      expect(request.evictedCount).toBe(0);
      expect(JSON.stringify(request.turnMessages)).not.toContain("/data/alice/");
      if (request.engaged === true) engaged += 1;
    }
    expect(engaged).toBeGreaterThan(2);
  });

  it("keeps a run's start for the next run when that run's history is the transcript, as a chat's next turn is", async () => {
    const manager = new RuntimeContextManager({ thresholds, windowMax: 1_500 });
    const first = runInput("alice", 20, 40);
    const last = await manager.assemble(first);
    const digestOf = (messages: readonly Message[]) => messages.find((m) => m.metadata?.[DROPPED_DIGEST_METADATA_KEY] === true);
    const sent = (messages: readonly Message[]) => messages.filter((m) => m.role !== "system" && m.role !== "developer" && m !== digestOf(messages));
    expect(last.evictedCount).toBeGreaterThan(0);
    expect(digestOf(last.turnMessages)).toBeDefined();
    // The next run: the documented `history: run.messages.filter((m) => m.role !== "system")`, then its own input.
    const history = first.messages.filter((m) => m.role !== "system");
    const anchor = { systemPrompt: "You write files.", goal: "Now list them.", constraints: [] };
    const next = await manager.assemble({
      turn: 1,
      anchor,
      messages: [{ role: "system", content: anchor.systemPrompt }, ...history, { role: "user", content: "Now list them." }]
    });
    expect(sent(next.turnMessages)[0]).toEqual(sent(last.turnMessages)[0]);
    expect(sent(next.turnMessages)).toHaveLength(sent(last.turnMessages).length + 1); // and the new input
    expect(digestOf(next.turnMessages)).toEqual(digestOf(last.turnMessages));
    expect(next.evictedCount).toBe(last.evictedCount);
  });
});
