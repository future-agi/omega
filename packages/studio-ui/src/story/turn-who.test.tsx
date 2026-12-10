// @vitest-environment jsdom
// Who a turn's label names in Graph. The run record carries no actor (who started it), so under omega serve, where the
// server reports a signed-in caller (info.caller, or null for a request it verified as no one), a turn may be another
// caller's: its label names no one rather than "You". omega dev reports no caller (info.caller absent): the person at
// this Studio started every turn, and the label says "You".
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCaller, StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";
import type { StoryColumnProps } from "./StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown, info: undefined as unknown, seen: [] as unknown[] }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: { pageLink: (hash: string) => hash, get info() { return state.info; } } })
}));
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

const { TurnView } = await import("./TurnView.js");

const at = "2026-11-16T00:00:00Z";
const view = (id: string): StudioRunView => ({ id, workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Done", supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "support" });
const record = (id: string): ConversationRunRecord => ({ runId: id, status: "succeeded", view: view(id), totals: undefined, decisions: [], live: undefined });
const version = { runId: "run_2", number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
const turnProps = (caller: StudioCaller | null | undefined): TurnViewProps => ({ turn: { number: 2, versions: [version] }, version, record: record("run_2"),
  parent: undefined, agent: "Support", graph: undefined, selected: false, saysPageStatus: false, atRest: false, last: false,
  level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "#/t/thread_1?run=run_2",
  onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
  canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined, caller });

/** The turn's label as a reader sees it, and its who part (null when it names no one). */
function label(caller: StudioCaller | null | undefined): { readonly text: string; readonly who: string | null } {
  const doc = new DOMParser().parseFromString(renderToStaticMarkup(<TurnView {...turnProps(caller)} />), "text/html");
  const line = doc.querySelector(".turn-label")!;
  return { text: (line.textContent ?? "").trim(), who: line.querySelector(".turn-who")?.textContent ?? null };
}

const ada: StudioCaller = { kind: "user", name: "Ada", id: "u_ada" };

describe("a turn's label in Graph", () => {
  it("says You on omega dev, which reports no caller", () => {
    expect(label(undefined).who).toBe("You");
    expect(label(undefined).text).toMatch(/^You · Turn 2 · /);
  });

  it("names no one when a caller is signed in, as the run does not record who started it", () => {
    for (const caller of [ada, { kind: "key", name: "CI" } as const, { kind: "user", name: "u_1", unnamed: true } as const]) {
      const { text, who } = label(caller);
      expect(who).toBeNull();
      expect(text).not.toMatch(/\bYou\b/);
      expect(text).toMatch(/^Turn 2 · /);
    }
  });

  it("names no one when omega serve verified no caller for the request", () => {
    expect(label(null).who).toBeNull();
    expect(label(null).text).toMatch(/^Turn 2 · /);
  });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
const noop = () => undefined;
const storyProps: StoryColumnProps = {
  entryId: "support", agent: "Support", purpose: undefined, graph: undefined, schema: null, threadId: "thread_1",
  route: { kind: "entry", entryId: "support", runId: "run_1", xray: 0 }, live: undefined, canRun: false, agentReading: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
};
beforeEach(() => {
  state.conversation = { ready: true, totals: false, turns: turnsOf([{ id: "run_1", createdMs: 0 }]), runs: new Map([["run_1", record("run_1")]]) } satisfies Conversation;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: true, media: query, addEventListener: noop, removeEventListener: noop }));
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  state.info = undefined;
  vi.unstubAllGlobals();
});

describe("the story's turns", () => {
  const shown = async (): Promise<string> => {
    const { StoryColumn } = await import("./StoryColumn.js");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(<StoryColumn {...storyProps} />));
    // The picked turn's ▸ (turn-picked) is a shape beside the label, not its words.
    return (host.querySelector(".turn-label")?.textContent ?? "").replace("▸", "").trim();
  };

  it("take who is signed in from the server's info: You with no caller reported, no one named with one", async () => {
    state.info = { caller: undefined };
    expect(await shown()).toMatch(/^You · Turn 1/);
    act(() => root?.unmount());
    host?.remove();
    state.info = { caller: ada };
    const signedIn = await shown();
    expect(signedIn).toMatch(/^Turn 1/);
    expect(signedIn).not.toMatch(/\bYou\b/);
  });
});
