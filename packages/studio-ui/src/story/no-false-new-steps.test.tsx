// @vitest-environment jsdom
// "↓ N new steps" counts only steps that arrive from a running turn. A finished conversation opened in Graph on an
// earlier turn picked in Chat holds the story at that turn; as the finished turns' steps are read the story grows, and
// none of those steps is new: with nothing running the pill stays away.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { StoryColumnProps } from "./StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import type { TurnViewProps } from "./TurnView.js";
import { turnsOf } from "./turn-model.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown, height: 440 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { pageLink: (hash: string) => hash } }) }));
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
vi.mock("./TurnView.js", () => ({
  TurnView: (props: TurnViewProps) => <article data-testid="turn" data-turn={props.turn.number} data-run-id={props.version.runId} />
}));

const { StoryColumn } = await import("./StoryColumn.js");

const at = "2026-11-16T00:00:00Z";
const step = (nodeId: string, superstep: number) =>
  ({ nodeId, kind: "agent", status: "succeeded", superstep, startedAt: at, endedAt: at, input: null, output: "ok" });
const view = (id: string, read: boolean): StudioRunView => ({ id, workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at,
  startedAt: at, endedAt: at, output: "Done", supersteps: 3, steps: read ? [step("draft", 0), step("check", 1), step("send", 2)] : [], checkpoints: [],
  threadId: "thread_1", entryId: "support" } as unknown as StudioRunView);
const record = (id: string, read: boolean): ConversationRunRecord =>
  ({ runId: id, status: "succeeded", view: view(id, read), totals: undefined, decisions: [], live: undefined });
const ids = ["run_1", "run_2", "run_3"];
const conversation = (read: boolean): Conversation =>
  ({ ready: true, totals: false, turns: turnsOf(ids.map((id, index) => ({ id, createdMs: index * 1000 }))), runs: new Map(ids.map((id) => [id, record(id, read)])) });

const noop = () => undefined;
const storyProps = (runId: string): StoryColumnProps => ({
  entryId: "support", agent: "Support", purpose: undefined, graph: undefined, schema: null, threadId: "thread_1",
  route: { kind: "entry", entryId: "support", runId, xray: 0 }, live: undefined, canRun: false, agentReading: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const rect = HTMLElement.prototype.getBoundingClientRect;
beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: noop, removeEventListener: noop }));
  // Each turn is 500 px tall under the story's top; the story's box shows 400 px of it.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const turn = Number(this.dataset.turn ?? 0);
    const top = this.dataset.testid === "turn" ? (turn - 1) * 500 - (this.closest<HTMLElement>(".story-scroll")?.scrollTop ?? 0) : 0;
    return { top, bottom: top + 500, left: 0, right: 0, width: 0, height: this.dataset.testid === "turn" ? 500 : 400, x: 0, y: top, toJSON: () => ({}) };
  };
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get(this: HTMLElement) { return this.classList.contains("story-scroll") ? 400 : 0; } });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get(this: HTMLElement) { return this.classList.contains("story-scroll") ? state.height : 0; } });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  state.height = 440;
  HTMLElement.prototype.getBoundingClientRect = rect;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
  vi.unstubAllGlobals();
});

describe("the new steps pill on a finished conversation", () => {
  it("stays away while the story, held at a turn picked in Chat, grows as the finished turns are read", () => {
    // Graph opened on Turn 1 picked in Chat, before the finished turns' steps are read.
    state.conversation = conversation(false);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps("run_1")} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    expect(box.dataset.following, "held at the picked turn").toBe("false");
    // The finished turns' steps are read; nothing runs.
    state.conversation = conversation(true);
    state.height = 1500;
    act(() => root!.render(<StoryColumn {...storyProps("run_1")} />));
    act(() => { box.dispatchEvent(new Event("scroll")); });
    expect(host.querySelector('[data-testid="new-steps"]') !== null, "new steps pill shown").toBe(false);
  });
});
