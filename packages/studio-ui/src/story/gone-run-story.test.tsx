// @vitest-environment jsdom
// The story under a run that is gone (rolled back, deleted, unknown): it shows no other run's turns and no decision of
// another run under the gone run's address (a fork's live approval card once sat under it), and keeps the composer so a
// new turn can be sent. Deterministic component test; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import type { Conversation } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";
import { at, record, show, storyProps, unmountStory } from "./story.test-helpers.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { pageLink: (hash: string) => hash, info: undefined } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", async () => {
  const { createElement } = await import("react");
  return { Composer: () => createElement("div", { "data-testid": "composer-mock" }) };
});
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
const pending = {
  id: "int_1", kind: "approval", status: "pending", resolution: null, nodeId: "approve", runId: "run_fork", threadId: "thread_1", entryId: "support",
  workflowId: "agent", label: null, key: "approval_1", checkpointId: "cp_1", reason: "Refund 40 USD for A-1042?", input: {}, answerSchema: null, createdAt: at, updatedAt: at,
  payload: { question: "Refund 40 USD for A-1042?" }
} as unknown as StudioInterrupt;

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: noop, removeEventListener: noop }));
  state.conversation = {
    ready: true, totals: false,
    turns: turnsOf([{ id: "run_1", createdMs: 0 }, { id: "run_fork", createdMs: 1 }]),
    runs: new Map([["run_1", record("run_1", "hello")], ["run_fork", record("run_fork", "A-2001", [pending])]])
  } satisfies Conversation;
});
afterEach(() => { unmountStory(); vi.unstubAllGlobals(); });

describe("the story of a run that is gone", () => {
  it("shows no turn and no decision of another run, and keeps the composer", async () => {
    const page = await show(storyProps("run_gone", { goneRun: true }));
    expect(page.querySelectorAll('[data-testid="turn"]')).toHaveLength(0);
    expect(page.textContent).not.toContain("A-2001");
    expect(page.querySelector('[data-testid="composer-mock"]')).not.toBeNull();
  });

  it("shows the thread's turns when the routed run is not gone", async () => {
    const page = await show(storyProps("run_gone"));
    expect(page.querySelectorAll('[data-testid="turn"]').length).toBeGreaterThan(0);
    expect(page.textContent).toContain("A-2001");
  });
});
