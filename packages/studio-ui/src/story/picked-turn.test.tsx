// @vitest-environment jsdom
// The turn the page shows in Graph (the URL's run, "Turn N · Branch 1" in the header, the map) is the story's marked turn:
// a shape and aria-current, as the Chat rail marks its "Turn N" row, never colour alone. A turn picked above the newest
// is brought into view and the story stops following the end there. And going from Chat to Graph on a wide window keeps
// the conversations rail open, as Chat opens it.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";
import type { StoryColumnProps } from "./StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown, mockTurn: false, height: 1500, turnHeight: 500 }));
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
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null, selectedRowKey: () => undefined }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
const turnReader = vi.hoisted(() => ({ watch: (_onRead: (runId: string) => void): void => undefined }));
vi.mock("./read-turn.js", () => ({ watchReadTurn: (_box: HTMLElement, onRead: (runId: string) => void) => {
  turnReader.watch(onRead);
  return { sync: () => undefined, stop: () => undefined };
} }));
vi.mock("./TurnView.js", async (original) => {
  const real = await original<typeof import("./TurnView.js")>();
  return {
    ...real,
    TurnView: (props: TurnViewProps) => state.mockTurn
      ? <article data-testid="turn" data-turn={props.turn.number} data-run-id={props.version.runId} data-selected={props.selected} />
      : real.TurnView(props)
  };
});

const { TurnView } = await import("./TurnView.js");
const { StoryColumn } = await import("./StoryColumn.js");

const at = "2026-11-16T00:00:00Z";
const view = (id: string): StudioRunView => ({ id, workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Done", supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "support" });
const record = (id: string): ConversationRunRecord => ({ runId: id, status: "succeeded", view: view(id), totals: undefined, decisions: [], live: undefined });
const version = { runId: "run_2", number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
const turnProps = (selected: boolean): TurnViewProps => ({ turn: { number: 2, versions: [version] }, version, record: record("run_2"),
  parent: undefined, agent: "Support", graph: undefined, selected, saysPageStatus: false, atRest: false, last: false,
  level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "#/t/thread_1?run=run_2",
  onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
  canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined });

const noop = () => undefined;
const storyProps = (runId: string | undefined): StoryColumnProps => ({
  entryId: "support", agent: "Support", purpose: undefined, graph: undefined, schema: null, threadId: "thread_1",
  route: { kind: "entry", entryId: "support", runId, xray: 0 }, live: undefined, canRun: false, agentReading: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const rect = HTMLElement.prototype.getBoundingClientRect;
beforeEach(() => {
  const ids = ["run_1", "run_2", "run_3"];
  state.conversation = {
    ready: true, totals: false, turns: turnsOf(ids.map((id, index) => ({ id, createdMs: index * 1000 }))), runs: new Map(ids.map((id) => [id, record(id)]))
  } satisfies Conversation;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: noop, removeEventListener: noop }));
  // Each turn is 500 px tall under the story's top; the story's box shows 400 px of it.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const turn = Number(this.dataset.turn ?? 0);
    const top = this.dataset.testid === "turn" ? (turn - 1) * state.turnHeight - (this.closest<HTMLElement>(".story-scroll")?.scrollTop ?? 0) : 0;
    return { top, bottom: top + 500, left: 0, right: 0, width: 0, height: this.dataset.testid === "turn" ? 500 : 400, x: 0, y: top, toJSON: () => ({}) };
  };
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get(this: HTMLElement) { return this.classList.contains("story-scroll") ? 400 : 0; } });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get(this: HTMLElement) { return this.classList.contains("story-scroll") ? state.height : 0; } });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  state.mockTurn = false;
  state.height = 1500;
  state.turnHeight = 500;
  HTMLElement.prototype.getBoundingClientRect = rect;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
  vi.unstubAllGlobals();
});

describe("the turn picked in Graph", () => {
  it("is marked with a shape and aria-current, and only that turn", () => {
    const doc = new DOMParser().parseFromString(renderToStaticMarkup(<TurnView {...turnProps(true)} />), "text/html");
    const turn = doc.querySelector('[data-testid="turn"]')!;
    expect(turn.getAttribute("aria-current")).toBe("true");
    expect(turn.querySelector('.turn-head [data-testid="turn-picked"]')?.textContent).toBe("▸");
    const other = new DOMParser().parseFromString(renderToStaticMarkup(<TurnView {...turnProps(false)} />), "text/html");
    expect(other.querySelector('[data-testid="turn"]')!.hasAttribute("aria-current")).toBe(false);
    expect(other.querySelector('[data-testid="turn-picked"]')).toBeNull();
  });

  it("is scrolled into view when it is above the newest turn, and the story stops following the end there", () => {
    state.mockTurn = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps("run_2")} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    // Turn 2 starts 500 px down; the story shows it from its top, with the room the story keeps above a card.
    expect(box.scrollTop).toBe(484);
    expect(box.dataset.following).toBe("false");
  });

  it("stays in view when Graph opens on it while the turns are still short, as their steps come in", () => {
    // Graph opened on a turn picked in Chat: the turns are not read yet, so the whole story nearly fits its box.
    state.mockTurn = true;
    state.height = 440;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps("run_1")} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    expect(box.scrollTop).toBe(0);
    act(() => { box.dispatchEvent(new Event("scroll")); });
    // The turns' steps come in and the story grows: the picked first turn stays where it is shown, not the newest.
    state.height = 1500;
    act(() => { box.dispatchEvent(new Event("scroll")); });
    expect(box.scrollTop).toBe(0);
    expect(box.dataset.following).toBe("false");
  });
  it("is shown from its top when only its first lines sit low in the story's box as Graph opens", () => {
    // Graph opened on Turn 2 picked in Chat while the turns are short: its head sits low in the box, its content below it.
    state.mockTurn = true;
    state.turnHeight = 300;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps("run_2")} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    expect(box.scrollTop, "the story shows the picked turn from its top").toBe(284);
    expect(box.dataset.following).toBe("false");
  });
  it("is shown once the story is tall enough to reach it, when Graph opens on it before the turns are read", () => {
    // Graph opened on Turn 2 picked in Chat before the turns' steps are read: the story cannot scroll down to it yet.
    state.mockTurn = true;
    state.height = 440;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps("run_2")} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    // The steps come in, the story grows and draws again: the picked turn is shown from its top.
    state.height = 1500;
    act(() => root!.render(<StoryColumn {...storyProps("run_2")} />));
    expect(box.scrollTop, "the story shows the picked turn from its top").toBe(484);
    expect(box.dataset.following).toBe("false");
  });
  it("is left where the reader scrolled to it, while one picked afterwards is shown from its top", async () => {
    state.mockTurn = true;
    let read = (_runId: string): void => undefined;
    turnReader.watch = (onRead) => { read = onRead; };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    let picked = "run_3";
    const draw = () => act(async () => root!.render(<StoryColumn {...storyProps(picked)} onReadTurn={(id) => { if (id === picked) return false; picked = id; return true; }} />));
    await draw();
    await act(async () => { await vi.dynamicImportSettled(); });
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    // The wheel stops inside Turn 2, 300 px under its head; the address and the map move to it, the story does not.
    box.scrollTop = 800;
    read("run_2");
    expect(picked).toBe("run_2");
    await draw();
    await draw();
    expect(box.scrollTop).toBe(800);
    // The turn already shown says nothing new, and a turn picked by hand is brought into view as ever.
    read("run_2");
    picked = "run_1";
    await draw();
    expect(box.scrollTop).toBe(0);
    picked = "run_2";
    await draw();
    expect(box.scrollTop).toBe(484);
  });
  it("is shown from its top when the turns, short as Graph opens, grow as they are read", () => {
    // Graph opened on Turn 2 picked in Chat: unread, the turns are short and Turn 2 sits high in the box; read, it is far below.
    state.mockTurn = true;
    state.turnHeight = 100;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps("run_2")} />));
    const box = host.querySelector<HTMLElement>(".story-scroll")!;
    expect(box.scrollTop).toBe(0);
    state.turnHeight = 500;
    state.height = 1600;
    act(() => root!.render(<StoryColumn {...storyProps("run_2")} />));
    expect(box.scrollTop, "the story shows the picked turn from its top").toBe(484);
  });
});
