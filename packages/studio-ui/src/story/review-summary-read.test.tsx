// @vitest-environment jsdom
// The story's review summary reads a run's feedback only once that run was read: a link to a run that is gone (rolled
// back, deleted) would otherwise ask for its feedback, a 404, before the page knows it is gone. Deterministic component
// test; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";
import { record, show, storyProps, unmountStory } from "./story.test-helpers.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown, reviewed: [] as (string | undefined)[] }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { pageLink: (hash: string) => hash, info: undefined } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", () => ({ Composer: () => null }));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: ({ runId }: { runId: string | undefined }) => { state.reviewed.push(runId); return null; } }));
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
async function settle(): Promise<void> {
  const { act } = await import("react");
  for (let turn = 0; turn < 6; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: noop, removeEventListener: noop }));
  state.reviewed.length = 0;
  state.conversation = {
    ready: true, totals: false, turns: turnsOf([{ id: "run_1", createdMs: 0 }]), runs: new Map([["run_1", record("run_1", "hello")]])
  } satisfies Conversation;
});
afterEach(() => { unmountStory(); vi.unstubAllGlobals(); });

describe("the story's review summary", () => {
  it("reads no feedback for a routed run that is not read", async () => {
    await show(storyProps("run_gone"));
    await settle();
    expect(state.reviewed.length).toBeGreaterThan(0);
    expect(state.reviewed.every((runId) => runId === undefined)).toBe(true);
  });

  it("reads the feedback of a routed run that was read", async () => {
    await show(storyProps("run_1"));
    await settle();
    expect(state.reviewed).toContain("run_1");
  });
});
