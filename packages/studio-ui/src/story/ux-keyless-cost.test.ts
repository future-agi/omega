// Missing usage is distinct from measured $0, including for a function model. Recorded token counts with no price
// show "$—" with the reason; a $0 provider price with counts shows "$0.00" and its rates.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioModelCall } from "@omega/studio-protocol/client";
import { ModelDetails } from "../calls/CallsTab.js";
import { costHint, costWords as callCostWords } from "../calls/call-words.js";
import type { TurnCostTotals, TurnTotals } from "../run/run-totals.js";
import { runLine } from "./run-line.js";
import { RunLineView } from "./RunLineView.js";

const DEMO = "support-function-deterministic";
const PROVIDER = "openrouter:google/gemini-3.5-flash";
const REASON = "Runs on this machine, no provider bill";
const TOTAL_REASON = "Nothing billed: each call ran on this machine or is priced at $0";
const USAGE = { inputTokens: 12, outputTokens: 3, totalTokens: 15 };

const call = (over: Partial<StudioModelCall> = {}): StudioModelCall => ({
  callId: "model_run_1_0", model: DEMO, turn: 0, startedAt: null, durationMs: 40, usage: null, costUsd: null, toolCalls: [], content: null, ...over
});
/** A function model's call as the server records it: priced at $0, with no rates. */
const ranHere = (over: Partial<StudioModelCall> = {}) => call({ costUsd: 0, ...over });
const totals = (modelCalls: number, cost: TurnCostTotals, reportedCalls = 0): TurnTotals => ({
  runId: "run_1", status: "succeeded", live: false, wallMs: 1600, agentMs: 1600, humanWaitMs: 0, idleMs: 0, waits: 0, modelCalls, toolCalls: 0,
  models: [DEMO], tokens: { input: reportedCalls * 12, output: reportedCalls * 3, reasoning: 0, total: reportedCalls * 15, reportedCalls }, cost, steps: []
});
const line = (turn: TurnTotals) => runLine({ status: "succeeded", totals: turn });
const lineHtml = (turn: TurnTotals) => renderToStaticMarkup(createElement(RunLineView, { line: line(turn), selected: true }));
const rowHtml = (shown: StudioModelCall) => renderToStaticMarkup(createElement(ModelDetails, { call: shown }));

describe("the keyless demo says what its runs cost", () => {
  it("a turn without reported tokens does not claim a measured free cost", () => {
    const turn = totals(2, { usd: 0, pricedCalls: 2, unpriced: [] });
    expect(line(turn)).toMatchObject({ parts: ["1.6 s", "2 model calls", "cost unknown (no call reported tokens)"], costHint: undefined });
    const html = lineHtml(turn);
    expect(html).toContain("cost unknown (no call reported tokens)");
    expect(html).not.toContain("$0.00");
    const free = lineHtml(totals(2, { usd: 0, pricedCalls: 2, unpriced: [] }, 2));
    expect(free).toContain(`title="${TOTAL_REASON}."`);
    expect(free).toContain('data-testid="run-line-cost">$0.00</span>');
    // The call's row: $0.00 (not $0.0000), the same reason one hover away, and no price line: no price was used.
    expect(callCostWords(0)).toBe("$0.00");
    expect(costHint(ranHere())).toBe(REASON);
    const withoutUsage = rowHtml(ranHere());
    expect(withoutUsage).toContain("cost unknown (no call reported tokens)");
    expect(withoutUsage).not.toContain("$0.00");
    const row = rowHtml(ranHere({ usage: USAGE }));
    expect(row).toContain(`<dd title="${REASON}">$0.00</dd>`);
    expect(row).not.toContain('data-testid="call-price"');
    expect(row).not.toContain("$—");
  });

  it("a provider model without a price still reads $— with its reason", () => {
    const turn = totals(1, { usd: null, pricedCalls: 0, unpriced: [{ model: PROVIDER, calls: 1, reason: "no-price", pricedNow: false }] }, 1);
    expect(line(turn).parts.at(-1)).toBe(`No price set for ${PROVIDER}`);
    expect(line(turn).costHint).toBe(`No price set for ${PROVIDER}.`);
    const unpriced = call({ model: PROVIDER, usage: USAGE });
    expect(callCostWords(unpriced.costUsd)).toBe("$—");
    expect(costHint(unpriced)).toBe(`No price set for ${PROVIDER}`);
    expect(rowHtml(unpriced)).toContain(`<dd title="No price set for ${PROVIDER}">$—</dd>`);
    // A $0 price you set for a provider's model is a price: the call keeps its rates, reads $0.00, and never says it ran here.
    const free = call({ model: PROVIDER, usage: USAGE, costUsd: 0, price: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 } });
    expect(callCostWords(free.costUsd)).toBe("$0.00");
    expect(costHint(free)).toBeUndefined();
    expect(rowHtml(free)).toContain('data-testid="call-price"');
    expect(rowHtml(free)).not.toContain(REASON);
  });

  it("a turn mixing a function model and an unpriced provider model counts the function model as priced at 0", () => {
    const turn = totals(2, { usd: 0, pricedCalls: 1, unpriced: [{ model: PROVIDER, calls: 1, reason: "no-price", pricedNow: false }] }, 1);
    // Partly priced keeps its words: the function model's call is the priced one, at $0.00; the hover names the unpriced model.
    expect(line(turn).parts.at(-1)).toBe("cost: 1 of 2 calls priced ($0.00)");
    expect(line(turn).costHint).toBe(`No price set for ${PROVIDER}.`);
    // Each call's row says its own cost and why.
    expect([callCostWords(ranHere().costUsd), costHint(ranHere())]).toEqual(["$0.00", REASON]);
    const unpriced = call({ model: PROVIDER, usage: USAGE, callId: "model_run_1_1", turn: 1 });
    expect([callCostWords(unpriced.costUsd), costHint(unpriced)]).toEqual(["$—", `No price set for ${PROVIDER}`]);
  });
});
