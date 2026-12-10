// @vitest-environment jsdom
// A chat retry is a new run with no lineage whose input repeats an earlier turn's chat turn id: the story labels it
// "Repeated from Turn 1" after its own "Turn 2", and the who part of the label stays as it is. Deterministic component
// test; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";
import { record, show, storyProps, unmountStory } from "./story.test-helpers.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { pageLink: (hash: string) => hash, info: undefined } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", () => ({ Composer: () => null }));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: () => null }));
vi.mock("./useConversation.js", () => ({ useConversation: () => state.conversation }));
vi.mock("./reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined], LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("./StopAllTurns.js", () => ({ StopAllTurns: () => null }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null, selectedRowKey: () => undefined }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

vi.setConfig({ testTimeout: 30_000 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noop = () => undefined;
const chat = (turn: string, message: string) => ({ message, history: [], chat: { turn, after: null } });
const labelOf = (page: HTMLElement, runId: string) => page.querySelector(`[data-testid="turn"][data-run-id="${runId}"] .turn-label`);

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: noop, removeEventListener: noop }));
  state.conversation = {
    ready: true, totals: false,
    turns: turnsOf([{ id: "run_1", createdMs: 0 }, { id: "run_2", createdMs: 1 }, { id: "run_3", createdMs: 2 }]),
    runs: new Map([
      ["run_1", record("run_1", chat("turn_a", "Refund A-1042"))],
      ["run_2", record("run_2", chat("turn_a", "Refund A-1042"))],
      ["run_3", record("run_3", chat("turn_b", "And A-2001?"))]
    ])
  } satisfies Conversation;
});
afterEach(() => { unmountStory(); vi.unstubAllGlobals(); });

describe("a retried chat turn", () => {
  it("says which turn it repeats, after its own turn number", async () => {
    const page = await show(storyProps("run_2"));
    const label = labelOf(page, "run_2");
    expect(label?.querySelector('[data-testid="turn-repeat"]')?.textContent).toBe(" · Repeated from Turn 1");
    expect((label?.textContent ?? "").replace("▸", "").trim()).toMatch(/^You · Turn 2 · .+ · Repeated from Turn 1$/);
    expect(label?.querySelector(".turn-who")?.textContent).toBe("You");
  });

  it("labels no repeat on the first turn or on a turn of its own", async () => {
    const page = await show(storyProps("run_3"));
    expect(labelOf(page, "run_1")?.querySelector('[data-testid="turn-repeat"]')).toBeNull();
    expect(labelOf(page, "run_3")?.querySelector('[data-testid="turn-repeat"]')).toBeNull();
  });
});
