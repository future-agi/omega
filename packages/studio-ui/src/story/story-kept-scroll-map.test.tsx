// @vitest-environment jsdom
// Going from the story to the map and back on a narrow window keeps where the reader was, including when the browser
// drops a hidden box's scroll position (Firefox on display: none).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { StoryColumnProps } from "./StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown }));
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
vi.mock("./TurnView.js", () => ({ TurnView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const { StoryColumn } = await import("./StoryColumn.js");

const at = "2026-11-16T00:00:00Z";
const view = (id: string): StudioRunView => ({ id, workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Done", supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "router" });
const record = (id: string): ConversationRunRecord => ({ runId: id, status: "succeeded", view: view(id), totals: undefined, decisions: [], live: undefined });
const noop = () => undefined;

const storyProps = (extra: Partial<StoryColumnProps> = {}): StoryColumnProps => ({
  entryId: "router", agent: "Router", purpose: undefined, graph: undefined, schema: null, threadId: "thread_1",
  route: { kind: "entry", entryId: "router", runId: "run_2", xray: 0 }, live: undefined, canRun: false, agentReading: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop,
  ...extra
});

/** Defines a writable scrollTop on `box` in jsdom so tests can drive and assert scroll restore. */
function makeScrollable(box: HTMLElement): void {
  let top = 0;
  Object.defineProperty(box, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; } });
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  const ids = ["run_1", "run_2"];
  state.conversation = {
    ready: true, totals: false, turns: turnsOf(ids.map((id, index) => ({ id, createdMs: index * 1000 }))), runs: new Map(ids.map((id) => [id, record(id)]))
  } satisfies Conversation;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: noop, removeEventListener: noop }));
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.unstubAllGlobals();
});

describe("StoryColumn kept scroll across map visibility", () => {
  it("restores scrollTop after shown goes false (and a hidden scroll resets to 0) then true", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps()} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    makeScrollable(box);

    box.scrollTop = 236;
    act(() => { box.dispatchEvent(new Event("scroll")); });

    act(() => root!.render(<StoryColumn {...storyProps({ shown: false })} />));
    box.scrollTop = 0;
    act(() => { box.dispatchEvent(new Event("scroll")); });

    act(() => root!.render(<StoryColumn {...storyProps({ shown: true })} />));
    expect(box.scrollTop).toBe(236);
  });

  it("keeps a scrolled-up reader at their restored position, and away from following", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps({ shown: true })} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    makeScrollable(box);
    let visible = true;
    Object.defineProperty(box, "clientHeight", { configurable: true, get: () => (visible ? 380 : 0) });
    Object.defineProperty(box, "scrollHeight", { configurable: true, get: () => (visible ? 851 : 0) });

    act(() => {
      box.dispatchEvent(new Event("wheel", { bubbles: true }));
      box.scrollTop = 236;
      box.dispatchEvent(new Event("scroll"));
    });
    expect(box.dataset.following).toBe("false");

    visible = false;
    act(() => root!.render(<StoryColumn {...storyProps({ shown: false })} />));
    box.scrollTop = 0;
    act(() => { box.dispatchEvent(new Event("scroll")); });

    visible = true;
    act(() => root!.render(<StoryColumn {...storyProps({ shown: true })} />));
    act(() => { box.dispatchEvent(new Event("scroll")); });
    expect(box.scrollTop).toBe(236);
    expect(box.dataset.following).toBe("false");
  });

  it("keeps the saved scroll when replaced clears while shown is false, then restores when shown turns true", () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps({ shown: true })} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    makeScrollable(box);

    box.scrollTop = 236;
    act(() => { box.dispatchEvent(new Event("scroll")); });

    const step = <div data-testid="step" />;
    act(() => root!.render(<StoryColumn {...storyProps({ shown: false, replaced: step })} />));
    box.scrollTop = 0;
    act(() => { box.dispatchEvent(new Event("scroll")); });

    act(() => root!.render(<StoryColumn {...storyProps({ shown: false, replaced: undefined })} />));
    expect(box.scrollTop).toBe(0);
    act(() => { box.dispatchEvent(new Event("scroll")); });

    act(() => root!.render(<StoryColumn {...storyProps({ shown: true, replaced: undefined })} />));
    expect(box.scrollTop).toBe(236);
  });
});
