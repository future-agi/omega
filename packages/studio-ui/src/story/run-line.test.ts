// The run line (STUDIO-10X §6.4 item 6, calm rules 4 and 16): its numbers are the server's totals, said in one quiet
// line; cost only for priced calls ("$0.002", "cost: 2 of 3 calls priced", "$—" with the reason); time with a person's
// time said apart after the time worked; nothing numeric without totals or while the turn still runs.
import { describe, expect, it } from "vitest";
import type { TurnTotals } from "../run/run-totals.js";
import { costWords, deltaWords, runLine, seconds, timeWords, tokenWords, usd } from "./run-line.js";

const totals = (over: Partial<TurnTotals> = {}): TurnTotals => ({
  runId: "r", status: "succeeded", live: false, wallMs: 6300, agentMs: 2200, humanWaitMs: 4100, idleMs: 0, waits: 1, modelCalls: 2, toolCalls: 2,
  models: ["vertex:gemini-3.5-flash"], tokens: { input: 300, output: 40, reasoning: 15, total: 355, reportedCalls: 2 },
  cost: { usd: 0.001, pricedCalls: 2, unpriced: [] }, steps: [], ...over
});

describe("run line words", () => {
  it("formats seconds and dollars", () => {
    expect([seconds(400), seconds(6300), seconds(125_000), seconds(120_000)]).toEqual(["0.4 s", "6.3 s", "2 min 5 s", "2 min"]);
    expect([usd(0.002), usd(0.0006), usd(0.12), usd(0), usd(1.5), usd(0.00001)]).toEqual(["$0.002", "$0.0006", "$0.12", "$0.00", "$1.50", "under $0.0001"]);
  });

  it("says a person's time apart from the turn's time", () => {
    expect(timeWords(totals())).toBe("2.2 s run · 4.1 s waiting for you");
    expect(timeWords(totals({ humanWaitMs: 0, wallMs: 2200 }))).toBe("2.2 s");
    expect(timeWords(totals({ idleMs: 3000 }))).toBe("2.2 s run · 4.1 s waiting for you · 3.0 s stopped");
  });

  it("prices only priced calls", () => {
    expect(costWords(totals().cost, 2)).toEqual({ text: "$0.001", hint: undefined });
    expect(costWords({ usd: 0.003, pricedCalls: 2, unpriced: [{ model: "vertex:gemini-3.5-pro", calls: 1, reason: "no-price", pricedNow: false }] }, 3))
      .toEqual({ text: "cost: 2 of 3 calls priced ($0.003)", hint: "No price set for vertex:gemini-3.5-pro." });
    expect(costWords({ usd: null, pricedCalls: 0, unpriced: [{ model: "fn", calls: 1, reason: "no-usage", pricedNow: false }] }, 1))
      .toEqual({ text: "$—", hint: "fn reported no token counts for 1 call." });
    expect(costWords(totals().cost, 0)).toBeUndefined();
  });

  it("says when only some calls reported tokens", () => {
    expect(tokenWords(totals())).toBe("355 tokens");
    expect(tokenWords(totals({ tokens: { input: 32, output: 9, reasoning: 0, total: 41, reportedCalls: 1 } }))).toBe("41 tokens (1 of 2 calls reported tokens)");
    expect(tokenWords(totals({ modelCalls: 0 }))).toBeUndefined();
  });

  it("compares a version with the one it came from, by agent time and cost", () => {
    expect(deltaWords(totals({ agentMs: 2900, cost: { usd: 0.0016, pricedCalls: 2, unpriced: [] } }), totals(), 1)).toBe("vs Branch 1: +0.7 s run · +$0.0006");
    expect(deltaWords(totals({ agentMs: 1600 }), totals(), 2)).toBe("vs Branch 2: −0.6 s run · +$0.00");
  });

  it("leads with the run time without a person's wait, and compares branches by that same time", () => {
    const parent = totals({ agentMs: 2200, humanWaitMs: 4100, wallMs: 6300 });
    const child = totals({ agentMs: 1800, humanWaitMs: 400, wallMs: 2200 });
    const head = (t: TurnTotals) => runLine({ status: "succeeded", totals: t }).parts[0]!;
    expect(head(parent).startsWith(`${seconds(2200)} run`), "the time part leads with the time worked, labelled").toBe(true);
    expect(head(child).startsWith(`${seconds(1800)} run`), "the time part leads with the time worked, labelled").toBe(true);
    expect(head(child).includes(seconds(2200)), "the wall time (wait included) is not shown as the run time").toBe(false);
    const delta = runLine({ status: "succeeded", totals: child, parent: { number: 1, totals: parent } }).parts.at(-1)!;
    expect(delta.includes(`−${seconds(400)} run`), "the delta is labelled as the same run time the line leads with").toBe(true);
  });

  it("is the status alone without totals, or while the turn runs", () => {
    expect(runLine({ status: "succeeded", totals: undefined })).toEqual({ status: "succeeded", word: "Done", parts: [], costHint: undefined });
    expect(runLine({ status: "running", totals: totals({ live: true }) }).parts).toEqual([]);
    // A turn queued to start (⋯ > Run options: a delay, a busy conversation) says Queued and no numbers yet.
    expect(runLine({ status: "queued", totals: totals({ live: false }) })).toEqual({ status: "queued", word: "Queued", parts: [], costHint: undefined });
    expect(runLine({ status: "failed", totals: undefined, failedAt: "Sync to CRM" }).word).toBe("Failed at Sync to CRM");
  });

  it("says no figure of a turn that nothing was measured of: a chat from a file has its words only", () => {
    const none = totals({ wallMs: 0, agentMs: 0, humanWaitMs: 0, waits: 0, modelCalls: 0, toolCalls: 0, models: [], cost: { usd: null, pricedCalls: 0, unpriced: [] } });
    expect(runLine({ status: "succeeded", totals: none })).toEqual({ status: "succeeded", word: "Done", parts: [], costHint: undefined });
  });

  it("lists the numbers in order, the sum the server derived", () => {
    expect(runLine({ status: "succeeded", totals: totals() }).parts).toEqual(["2.2 s run · 4.1 s waiting for you", "2 model calls", "355 tokens", "$0.001"]);
    expect(runLine({ status: "succeeded", totals: totals({ modelCalls: 0, cost: { usd: null, pricedCalls: 0, unpriced: [] } }) }).parts)
      .toEqual(["2.2 s run · 4.1 s waiting for you", "did not call a model"]);
    for (const status of ["cancelled", "interrupted"] as const) {
      expect(runLine({ status, totals: totals({ status, modelCalls: 0, cost: { usd: null, pricedCalls: 0, unpriced: [] } }) }).parts[1]).toBe("no model call had ended");
    }
  });

  it("ends with what the turn used together with the agents it asked, and says nothing of them otherwise", () => {
    const asked = { runs: 1, modelCalls: 2, tokens: { input: 1100, output: 123, reasoning: 0, total: 1223, reportedCalls: 2 }, cost: { usd: 0.0043, pricedCalls: 2, unpriced: [] } };
    const line = (over: Partial<TurnTotals>) => runLine({ status: "succeeded", totals: totals(over) });
    expect(line({ asked }).parts).toEqual(["2.2 s run · 4.1 s waiting for you", "2 model calls", "355 tokens", "$0.001", "with asked agents: 4 model calls, 1578 tokens, $0.0053"]);
    // One without a price: the sum says how many calls it covers, and the hover why.
    const free = line({ asked: { ...asked, cost: { usd: null, pricedCalls: 0, unpriced: [{ model: "house", calls: 2, reason: "no-price", pricedNow: false }] } } });
    expect(free.parts.at(-1)).toBe("with asked agents: 4 model calls, 1578 tokens, cost: 2 of 4 calls priced ($0.001)");
    expect(free.costHint).toContain("No price set for house");
    expect(line({ modelCalls: 0, tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }, asked }).parts.at(-1)).toBe("with asked agents: 2 model calls, 1223 tokens, $0.0043");
    expect(line({ asked: { ...asked, modelCalls: 0 } }).parts).toHaveLength(4);
  });

  it("says Waiting for you as a state, with no time, while the turn waits", () => {
    const waiting = runLine({ status: "waiting", totals: totals({ status: "waiting", wallMs: 11_300, humanWaitMs: 11_300 }) });
    expect(waiting.word).toBe("Waiting for you");
    expect(waiting.parts.join(" ")).not.toMatch(/\d+(\.\d)? s|waiting for you/);
    expect(waiting.parts).toEqual(["2 model calls", "355 tokens", "$0.001"]);
  });
});
