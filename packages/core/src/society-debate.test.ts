import { describe, expect, it } from "vitest";
import {
  renderSocietyDebateBlock,
  runSocietyDebate,
  selectSocietyDebaters,
  tallySocietyDebate,
  type SocietyDebateAnswer,
  type SocietyDebateContext,
  type SocietyDebateMajority,
} from "./society-debate.js";

// Strictly more than half of the vote weight approves: the rule `consensus(votes, "majority")` applies.
const majority: SocietyDebateMajority = (votes) => votes.filter((v) => v.approve).length * 2 > votes.length;
const ans = (memberId: string, answer: string): SocietyDebateAnswer => ({ memberId, answer });

describe("selectSocietyDebaters", () => {
  it("puts the owner first, then the others in society order, capped at fanOut", () => {
    expect(selectSocietyDebaters("c", ["a", "b", "c", "d"], 3)).toEqual(["c", "a", "b"]);
  });
  it("never returns fewer than the owner, whatever fanOut is", () => {
    for (const fanOut of [0, -4, Number.NaN]) {
      expect(selectSocietyDebaters("a", ["a", "b"], fanOut)).toEqual(["a"]);
    }
  });
  it("returns every member once when fanOut exceeds the society", () => {
    expect(selectSocietyDebaters("b", ["a", "b"], 10)).toEqual(["b", "a"]);
  });
  it("keeps an owner that is not in the member list, first", () => {
    expect(selectSocietyDebaters("z", ["a", "b"], 2)).toEqual(["z", "a"]);
  });
});

describe("renderSocietyDebateBlock", () => {
  const base: SocietyDebateContext = { round: 1, rounds: 3, debaters: ["a", "b", "c"], peerAnswers: [] };
  it("round 1 tells the member to answer alone and counts the other debaters", () => {
    const text = renderSocietyDebateBlock(base);
    expect(text).toContain("DEBATE ROUND 1 OF 3");
    expect(text).toContain("2 other member(s)");
    expect(text).not.toContain("Answer from");
  });
  it("later rounds show the member's own and every peer answer, and ask for a revision", () => {
    const text = renderSocietyDebateBlock({
      ...base, round: 2, previousAnswer: "mine", peerAnswers: [ans("b", "bee"), ans("c", "sea")],
    });
    expect(text).toContain("DEBATE ROUND 2 OF 3");
    expect(text).toContain("Your previous answer:\nmine");
    expect(text).toContain("Answer from b:\nbee");
    expect(text).toContain("Answer from c:\nsea");
    expect(text).toContain("revised answer");
  });
  it("omits the own-answer line when the member failed the previous round", () => {
    expect(renderSocietyDebateBlock({ ...base, round: 2, peerAnswers: [ans("b", "x")] })).not.toContain("Your previous answer");
  });
  it("clips a long answer to 2,000 characters plus an ellipsis, and leaves a 2,000-char one whole", () => {
    const long = "x".repeat(5_000);
    const exact = "y".repeat(2_000);
    const text = renderSocietyDebateBlock({ ...base, round: 2, peerAnswers: [ans("b", long), ans("c", exact)] });
    expect(text).toContain(`${"x".repeat(2_000)}…`);
    expect(text).not.toContain("x".repeat(2_001));
    expect(text).toContain(`${exact}\n`.slice(0, 2_001));
    expect(text).not.toContain(`${exact}…`);
  });
});

describe("tallySocietyDebate", () => {
  it("returns undefined for no answers", () => {
    expect(tallySocietyDebate([], "a", majority)).toBeUndefined();
  });
  it("counts answers equal ignoring case and whitespace runs as one candidate", () => {
    const w = tallySocietyDebate([ans("a", "Forty  Two"), ans("b", "forty two"), ans("c", "  FORTY\ttwo ")], "a", majority)!;
    expect(w.votes).toBe(3);
    expect(w.majority).toBe(true);
    expect(w.memberId).toBe("a");
  });
  it("picks the larger group even when the owner is in the smaller one", () => {
    const w = tallySocietyDebate([ans("a", "one"), ans("b", "two"), ans("c", "two")], "a", majority)!;
    expect(w.answer).toBe("two");
    expect(w.memberId).toBe("b");
    expect(w.votes).toBe(2);
    expect(w.majority).toBe(true);
  });
  it("breaks a tie toward the group holding the owner", () => {
    const w = tallySocietyDebate([ans("b", "two"), ans("a", "one")], "a", majority)!;
    expect(w.memberId).toBe("a");
    expect(w.majority).toBe(false); // 1 of 2 is not more than half
  });
  it("breaks a tie without the owner toward the group listed first", () => {
    const w = tallySocietyDebate([ans("b", "two"), ans("c", "three")], "a", majority)!;
    expect(w.memberId).toBe("b");
  });
  it("within the winning group the owner's own wording is the kept answer", () => {
    const w = tallySocietyDebate([ans("b", "yes"), ans("a", "YES")], "a", majority)!;
    expect(w.memberId).toBe("a");
    expect(w.answer).toBe("YES");
  });
  it("invariant over generated inputs: the winner is a real answer and holds a maximal group", () => {
    let seed = 7;
    const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 300; i++) {
      const size = 1 + rnd(7);
      const answers = Array.from({ length: size }, (_, k) => ans(`m${k}`, ["A", "b", " a ", "B", "c"][rnd(5)]!));
      const w = tallySocietyDebate(answers, "m0", majority)!;
      const key = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();
      const counts = new Map<string, number>();
      for (const a of answers) counts.set(key(a.answer), (counts.get(key(a.answer)) ?? 0) + 1);
      expect(w.votes).toBe(Math.max(...counts.values()));
      expect(counts.get(key(w.answer))).toBe(w.votes);
      expect(answers.some((a) => a.memberId === w.memberId && a.answer === w.answer)).toBe(true);
      expect(w.majority).toBe(w.votes * 2 > answers.length);
    }
  });
});

describe("runSocietyDebate", () => {
  const run = (over: Partial<Parameters<typeof runSocietyDebate>[0]> & { execute: Parameters<typeof runSocietyDebate>[0]["execute"] }) =>
    runSocietyDebate({
      societyId: "s", subtaskId: "t", objective: "obj", debaters: ["a", "b", "c"], rounds: 2, majority, ...over,
    });

  it("round 1 members get no peer answers; round 2 members get exactly the others' round-1 answers and their own", async () => {
    const seen: Array<{ id: string; ctx: SocietyDebateContext }> = [];
    const record = await run({
      execute: async (id, ctx) => { seen.push({ id, ctx }); return `${id}-r${ctx.round}`; },
    });
    expect(seen).toHaveLength(6);
    for (const s of seen.filter((x) => x.ctx.round === 1)) {
      expect(s.ctx.peerAnswers).toEqual([]);
      expect(s.ctx.previousAnswer).toBeUndefined();
    }
    const b2 = seen.find((x) => x.id === "b" && x.ctx.round === 2)!;
    expect(b2.ctx.previousAnswer).toBe("b-r1");
    expect(b2.ctx.peerAnswers.map((p) => p.answer)).toEqual(["a-r1", "c-r1"]);
    expect(b2.ctx.rounds).toBe(2);
    expect(b2.ctx.debaters).toEqual(["a", "b", "c"]);
    expect(record.rounds.map((r) => r.round)).toEqual([1, 2]);
    // All three differ: no cluster has a majority, so the owner's answer is kept as the fallback.
    expect(record.decidedBy).toBe("owner-fallback");
    expect(record.winner).toMatchObject({ memberId: "a", answer: "a-r2", votes: 1, majority: false });
    expect(record.dissent?.dissenters).toEqual(["b", "c"]);
  });

  it("debaters converge: round-2 answers that agree win by majority", async () => {
    const record = await run({
      execute: async (id, ctx) => (ctx.round === 1 ? id : "agreed"),
    });
    expect(record.winner).toMatchObject({ answer: "agreed", votes: 3, majority: true });
  });

  it("a debater that throws in round 1 gets no vote and is hidden from the others; it can recover", async () => {
    const peers: string[][] = [];
    const previous: Array<string | undefined> = [];
    const record = await run({
      execute: async (id, ctx) => {
        if (id === "b" && ctx.round === 1) throw new Error("boom");
        if (id === "b" && ctx.round === 2) previous.push(ctx.previousAnswer);
        if (id === "a" && ctx.round === 2) peers.push(ctx.peerAnswers.map((p) => p.memberId));
        return "same";
      },
    });
    expect(record.rounds[0]!.answers.find((x) => x.memberId === "b")).toMatchObject({ answer: "", error: "boom" });
    expect(peers).toEqual([["c"]]);
    expect(previous).toEqual([undefined]); // the failed round-1 attempt is not carried forward as an answer
    expect(record.winner.votes).toBe(3); // b answered in round 2
  });

  it("whitespace-only answers are failed answers with the 'empty answer' error", async () => {
    const record = await run({ execute: async (id) => (id === "c" ? "  \n " : "ok") });
    expect(record.rounds[1]!.answers.find((x) => x.memberId === "c")).toEqual({ memberId: "c", answer: "", error: "empty answer" });
    expect(record.winner.votes).toBe(2);
    expect(record.winner.majority).toBe(true);
  });

  it("throws the owner's failure when nobody answers in the final round", async () => {
    await expect(run({
      execute: async (id) => { throw new Error(`${id} down`); },
    })).rejects.toThrow("a down");
  });

  it("throws the first failure when the owner has none to report but all failed with empty answers", async () => {
    await expect(run({ execute: async () => "   " })).rejects.toThrow("empty answer");
  });

  it("throws when the debate has a failing owner but a peer answered only in round 1", async () => {
    const record = run({
      execute: async (id, ctx) => { if (ctx.round === 2) throw new Error(`${id} late`); return "x"; },
    });
    await expect(record).rejects.toThrow("a late");
  });

  it("a single round runs with no critique and one record round", async () => {
    const calls: number[] = [];
    const record = await run({ rounds: 1, execute: async (_id, ctx) => { calls.push(ctx.round); return "x"; } });
    expect(calls).toEqual([1, 1, 1]);
    expect(record.rounds).toHaveLength(1);
  });

  it("a single debater is its own winner", async () => {
    const record = await run({ debaters: ["solo"], execute: async () => "mine" });
    expect(record.winner).toMatchObject({ memberId: "solo", votes: 1, majority: true });
  });

  it("rethrows an execute error instead of recording it when the signal is aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    let calls = 0;
    await expect(run({
      signal: controller.signal,
      execute: async () => { calls += 1; controller.abort(reason); throw reason; },
    })).rejects.toBe(reason);
    expect(calls).toBe(1); // later debaters and rounds never ran
  });

  describe("judge", () => {
    it("a judge naming a debater overrides the vote and reports decidedBy judge with that member's vote tally", async () => {
      let input: Parameters<NonNullable<Parameters<typeof runSocietyDebate>[0]["judge"]>>[0] | undefined;
      const record = await run({
        execute: async (id) => (id === "c" ? "minority" : "majority"),
        judge: (i) => { input = i; return "c"; },
      });
      expect(record.decidedBy).toBe("judge");
      expect(record.winner).toMatchObject({ memberId: "c", answer: "minority", votes: 1, majority: false });
      expect(input).toMatchObject({ societyId: "s", subtaskId: "t", objective: "obj", owner: "a" });
      expect(input!.answers.map((x) => x.memberId)).toEqual(["a", "b", "c"]);
      expect(input!.rounds).toHaveLength(2);
    });
    it("the judged member's vote tally groups answers that differ only by case and whitespace", async () => {
      const variants: Record<string, string> = { a: "Forty  Two", b: "forty two", c: "  FORTY TWO\n", d: "seven" };
      const record = await run({
        debaters: ["a", "b", "c", "d"],
        rounds: 1,
        execute: async (id) => variants[id]!,
        judge: () => "a",
      });
      expect(record.decidedBy).toBe("judge");
      expect(record.winner).toMatchObject({ memberId: "a", votes: 3 });
    });
    it("the judge sees only the final round's successful answers", async () => {
      let seen: string[] = [];
      await run({
        execute: async (id) => { if (id === "b") throw new Error("x"); return "ok"; },
        judge: (i) => { seen = i.answers.map((x) => x.memberId); return "a"; },
      });
      expect(seen).toEqual(["a", "c"]);
    });
    it("passes the abort signal to the judge", async () => {
      const controller = new AbortController();
      let got: AbortSignal | undefined;
      await run({ signal: controller.signal, execute: async () => "x", judge: (i) => { got = i.signal; return "a"; } });
      expect(got).toBe(controller.signal);
    });
    it("falls back to the vote and says why when the judge names a member with no final answer", async () => {
      const record = await run({
        execute: async (id) => { if (id === "b") throw new Error("x"); return "ok"; },
        judge: () => "b",
      });
      expect(record.decidedBy).toBe("vote");
      expect(record.judgeError).toContain('"b"');
      expect(record.judgeError).toContain("names no member");
    });
    it("falls back to the vote and records the message when the judge throws or rejects", async () => {
      const sync = await run({ execute: async () => "x", judge: () => { throw new Error("judge sync"); } });
      expect(sync).toMatchObject({ decidedBy: "vote", judgeError: "debateJudge threw: judge sync" });
      const async_ = await run({ execute: async () => "x", judge: async () => { throw new Error("judge async"); } });
      expect(async_.judgeError).toBe("debateJudge threw: judge async");
    });
    it("a judge error during an abort is rethrown, not swallowed into a vote", async () => {
      const controller = new AbortController();
      const reason = new Error("aborted mid-judge");
      await expect(run({
        signal: controller.signal,
        execute: async () => "x",
        judge: () => { controller.abort(reason); throw reason; },
      })).rejects.toBe(reason);
    });
  });
});

describe("runSocietyDebate pacing", () => {
  const run = (over: Partial<Parameters<typeof runSocietyDebate>[0]> & { execute: Parameters<typeof runSocietyDebate>[0]["execute"] }) =>
    runSocietyDebate({
      societyId: "s", subtaskId: "t", objective: "obj", debaters: ["a", "b", "c"], rounds: 2, majority, ...over,
    });
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it("parallel runs a round's debaters at once", async () => {
    let inFlight = 0;
    let peak = 0;
    await run({
      parallel: true,
      execute: async (id) => { inFlight++; peak = Math.max(peak, inFlight); await wait(5); inFlight--; return id; },
    });
    expect(peak).toBe(3);
  });

  it("parallel records answers in debater order whatever finishes first", async () => {
    const delays: Record<string, number> = { a: 30, b: 15, c: 1 };
    let inFlight = 0;
    let peak = 0;
    const record = await run({
      parallel: true,
      execute: async (id) => { inFlight++; peak = Math.max(peak, inFlight); await wait(delays[id]!); inFlight--; return id; },
    });
    expect(record.rounds[0]!.answers.map((answer) => answer.memberId)).toEqual(["a", "b", "c"]);
    expect(peak).toBe(3);
  });

  it("stopOnConsensus ends after a unanimous round", async () => {
    let calls = 0;
    const record = await run({
      rounds: 3,
      stopOnConsensus: true,
      execute: async (id) => { calls++; return id === "a" ? "So the total is 42." : "42"; },
    });
    expect(calls).toBe(3);
    expect(record.rounds).toHaveLength(1);
    expect(record.stoppedAfterRound).toBe(1);
    expect(record.decidedBy).toBe("vote");
  });

  it("stopOnConsensus stops at the round where answers converge", async () => {
    let calls = 0;
    const record = await run({
      rounds: 4,
      stopOnConsensus: true,
      execute: async (id, ctx) => { calls++; return ctx.round === 1 ? id : "agreed"; },
    });
    expect(calls).toBe(6);
    expect(record.rounds).toHaveLength(2);
    expect(record.stoppedAfterRound).toBe(2);
    expect(record.winner.answer).toBe("agreed");
  });

  it("parallel abort rethrows and starts no later round", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    let calls = 0;
    await expect(run({
      parallel: true,
      signal: controller.signal,
      execute: async () => { calls++; controller.abort(reason); throw reason; },
    })).rejects.toBe(reason);
    expect(calls).toBe(3); // the whole first round ran together; round 2 did not start
  });

  it("with both flags off, every round runs and the record has no stoppedAfterRound", async () => {
    let calls = 0;
    const record = await run({ rounds: 3, execute: async () => { calls++; return "42"; } });
    expect(calls).toBe(9);
    expect(record.rounds).toHaveLength(3);
    expect(record.stoppedAfterRound).toBeUndefined();
    expect("stoppedAfterRound" in record).toBe(false);
  });

  it("parallel gives the same record as the sequential run for the same execute", async () => {
    const execute = async (id: string, ctx: SocietyDebateContext) => {
      if (id === "b" && ctx.round === 1) throw new Error("b failed");
      return `${id}-r${ctx.round} saw ${ctx.peerAnswers.map((peer) => peer.answer).join(",")} own ${ctx.previousAnswer ?? "-"}`;
    };
    const sequential = await run({ rounds: 3, execute });
    const parallel = await run({ rounds: 3, parallel: true, execute });
    expect(parallel).toEqual(sequential);
  });

  it("stopOnConsensus with a single debater runs every round", async () => {
    let calls = 0;
    const record = await run({ debaters: ["solo"], rounds: 3, stopOnConsensus: true, execute: async () => { calls++; return "42"; } });
    expect(calls).toBe(3);
    expect(record.rounds).toHaveLength(3);
    expect(record.stoppedAfterRound).toBeUndefined();
  });

  it("stopOnConsensus does not stop while a debater fails, even when the others agree", async () => {
    let answered = 0;
    const record = await run({
      rounds: 3,
      stopOnConsensus: true,
      execute: async (id) => { if (id === "b") throw new Error("x"); answered++; return "42"; },
    });
    expect(answered).toBe(6);
    expect(record.rounds).toHaveLength(3);
    expect(record.stoppedAfterRound).toBeUndefined();
  });
});
