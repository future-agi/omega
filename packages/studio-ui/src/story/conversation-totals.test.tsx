// The conversation's header line (one line across every turn: turns, agent time, tokens, cost), read from the server's
// thread totals only when it advertises them: without them the story shows no line at all (calm rule 5).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import { conversationLine } from "./run-line.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { pageLink: (hash: string) => hash } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("./useConversation.js", () => ({ useConversation: () => conversation }));
vi.mock("./reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined], LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("./useVersionKeys.js", () => ({ useVersionKeys: () => undefined }));
vi.mock("./useStoryFollow.js", () => ({
  useStoryFollow: () => ({ onScroll: () => undefined, follow: () => undefined, newSteps: 0, following: () => true }), waitingCard: () => null
}));
vi.mock("./TurnView.js", () => ({ TurnView: () => <div data-testid="turn" /> }));

const runId = "totals-run";
const noop = () => undefined;
const record: ConversationRunRecord = { runId, status: "succeeded", view: undefined, totals: undefined, decisions: [], live: undefined };
const tokens = { input: 1200, output: 640, reasoning: 0, total: 1840, reportedCalls: 4 };
const threadTotals = {
  threadId: "totals-thread", turns: 4, truncated: false, running: 0, wallMs: 20_000, agentMs: 12_300, humanWaitMs: 7_700, modelCalls: 4, toolCalls: 0, tokens,
  cost: { usd: 0.004, pricedCalls: 4, unpriced: [] }
};
let conversation: Conversation;
const props: StoryColumnProps = {
  entryId: "router", agent: "Router", purpose: undefined, graph: undefined, schema: null, threadId: "totals-thread",
  route: { kind: "entry", entryId: "router", runId, xray: 0 }, live: undefined, canRun: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
};
const render = () => renderToStaticMarkup(<StoryColumn {...props} />);

beforeEach(() => {
  conversation = { ready: true, totals: true, turns: turnsOf([{ id: runId, createdMs: 0 }]), runs: new Map([[runId, record]]) };
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }) });
});
afterEach(() => vi.unstubAllGlobals());

describe("conversation totals line", () => {
  it("shows the thread line when the capability is served and nothing when it is not", () => {
    conversation = { ...conversation, threadTotals };
    const html = render();
    expect(html).toContain('data-testid="conversation-totals"');
    expect(html).toContain("4 turns · agent 12.3 s · 1,840 tokens · $0.004");
    conversation = { ...conversation, threadTotals: undefined };
    expect(render()).not.toContain('data-testid="conversation-totals"');
  });

  it("says one turn in the singular, and partial pricing the way a run line does", () => {
    expect(conversationLine({ ...threadTotals, turns: 1 })!.parts[0]).toBe("1 turn");
    const partial = conversationLine({ ...threadTotals, cost: { usd: 0.003, pricedCalls: 2, unpriced: [{ model: "m", calls: 2, reason: "no-price", pricedNow: false }] } })!;
    expect(partial.parts).toContain("cost: 2 of 4 calls priced ($0.003)");
    expect(partial.costHint).toContain("No price set for m");
  });

  it("no line when the thread has no model calls", () => {
    expect(conversationLine({ ...threadTotals, turns: 0 })).toBeUndefined();
    expect(conversationLine({ ...threadTotals, modelCalls: 0, tokens: { ...tokens, total: 0, reportedCalls: 0 } })).toBeUndefined();
  });

  it("counts turns and branches apart where the story knows them, so a branch is never a turn", () => {
    expect(conversationLine({ ...threadTotals, turns: 3 }, { turns: 1, branches: 3 })!.parts[0]).toBe("1 turn · 3 branches");
    expect(conversationLine({ ...threadTotals, turns: 3 }, { turns: 3, branches: 0 })!.parts[0]).toBe("3 turns");
  });

  it("says newest 500 turns when the totals are truncated", () => {
    expect(conversationLine({ ...threadTotals, turns: 500, truncated: true })!.parts[0]).toBe("newest 500 turns");
    expect(conversationLine({ ...threadTotals, turns: 500 })!.parts[0]).toBe("500 turns");
  });
});
