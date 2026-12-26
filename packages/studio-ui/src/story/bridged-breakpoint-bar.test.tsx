// A bridged LangGraph static breakpoint keeps its run `waiting` (only a native core pause is `paused`), and its pending row
// is a `breakpoint` decision that no card shows. The bar under the turns reads it as the pause it is: "Paused before X" (or
// after) with Continue, which decides that row, not the run's own continue route. An open wait beside it, no rows, or a
// row without its lists keep the waiting bar. Drives the real StoryColumn on the Node lifecycle host.
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";

interface ComposerSeen {
  readonly phase: { readonly kind: string; readonly before?: string | undefined; readonly after?: string | undefined; readonly bridged?: true };
  readonly busy: boolean;
  readonly onContinue: () => void;
}
const seen = vi.hoisted(() => ({ composer: undefined as unknown }));

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: { pageLink: (hash: string) => hash, call: () => new Promise(() => undefined) }, gate: { kind: "ready" }, epoch: 1 })
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", () => ({
  Composer: (props: { phase: { kind: string } }) => {
    seen.composer = props;
    return createElement("div", { "data-testid": "composer", "data-phase": props.phase.kind });
  }
}));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: () => null }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../fork/LineageNote.js", () => ({ LineageNote: () => null }));
vi.mock("./useConversation.js", () => ({ useConversation: () => current }));
vi.mock("./reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined], LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("./useStoryFollow.js", () => ({
  useStoryFollow: () => ({ onScroll: () => undefined, follow: () => undefined, newSteps: 0, following: () => true }), waitingCard: () => null
}));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null, selectedRowKey: () => undefined }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("./TurnMenu.js", () => ({ TurnMenu: () => null }));
vi.mock("./VersionsSwitcher.js", () => ({ VersionsSwitcher: () => null }));
vi.mock("./TurnView.js", () => ({ TurnView: () => null }));

const iso = (ms: number) => new Date(Date.UTC(2026, 10, 25) + ms).toISOString();
const viewOf = (id: string, status: StudioRunView["status"], extra: Partial<StudioRunView> = {}): StudioRunView => ({
  id, workflowId: "graph", traceId: `trace-${id}`, status, createdAt: iso(1000), updatedAt: iso(1000), startedAt: iso(1000), endedAt: null,
  output: null, supersteps: 2, steps: [], checkpoints: [], threadId: "thread", entryId: "graph", ...extra
});
const recordOf = (view: StudioRunView, decisions: readonly StudioInterrupt[]): ConversationRunRecord =>
  ({ runId: view.id, status: view.status, view, totals: undefined, decisions, live: undefined });

const wait: StudioInterrupt = {
  id: "turn-1:wait:cp", runId: "turn-1", threadId: "thread", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "agent", label: null,
  key: "cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "ok?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: iso(2000), updatedAt: iso(2000), expiresAt: null, resolution: null
};
const pauseAt = (id: string, lists: { before?: string[]; after?: string[]; listed?: true }, nodeId = "tools"): StudioInterrupt => ({
  ...wait, id, kind: "breakpoint", nodeId, input: null, decisions: ["continue"], reason: "The graph paused.",
  breakpoint: { before: lists.before ?? [], after: lists.after ?? [], nextNodeIds: lists.before ?? [], ...(lists.listed === true ? { listed: true } : {}) }
});
const rootTools = pauseAt("turn-1:breakpoint:root", { before: ["tools"] });

let current: Conversation;
const conversationOf = (status: StudioRunView["status"], decisions: readonly StudioInterrupt[], extra: Partial<StudioRunView> = {}): Conversation => {
  const run = recordOf(viewOf("turn-1", status, extra), decisions);
  return { ready: true, totals: false, runs: new Map([[run.runId, run]]), turns: turnsOf([{ id: "turn-1", createdMs: 1000 }]) };
};
const noop = () => undefined;
let host: ActionHost | undefined;
const props: StoryColumnProps = {
  entryId: "graph", agent: "Graph", purpose: undefined, graph: undefined, schema: null, threadId: "thread",
  route: { kind: "thread", threadId: "thread", runId: "turn-1", xray: 0 }, live: undefined,
  canRun: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
};
const composer = () => seen.composer as ComposerSeen;
const mount = (extra: Partial<StoryColumnProps> = {}) => { host = new ActionHost(() => createElement(StoryColumn, { ...props, ...extra })); };

beforeEach(() => {
  seen.composer = undefined;
  vi.stubGlobal("document", { activeElement: null, body: {}, querySelector: () => null });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop,
    getSelection: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the bar under a bridged LangGraph static breakpoint", () => {
  it("an unlisted root breakpoint reads Paused before its node", () => {
    current = conversationOf("waiting", [rootTools]);
    mount();
    expect(composer().phase).toEqual({ kind: "paused", before: "Tools", bridged: true });
  });

  it("a listed subgraph child reads Parent › child", () => {
    current = conversationOf("waiting", [pauseAt("turn-1:breakpoint:child", { before: ["review:check"], listed: true }, "review")]);
    mount();
    expect(composer().phase).toEqual({ kind: "paused", before: "Review › Check", bridged: true });
  });

  it("a nested subgraph child keeps every segment", () => {
    current = conversationOf("waiting", [pauseAt("turn-1:breakpoint:nested", { before: ["outer:inner:check"], listed: true }, "outer")]);
    mount();
    expect(composer().phase).toEqual({ kind: "paused", before: "Outer › Inner › Check", bridged: true });
  });

  it("an after-side pause reads Paused after its nodes", () => {
    current = conversationOf("waiting", [pauseAt("turn-1:breakpoint:after", { after: ["a", "b"], listed: true }, "a")]);
    mount();
    expect(composer().phase).toMatchObject({ kind: "paused", after: "A, B", bridged: true });
    expect(composer().phase.before).toBeUndefined();
  });

  it("Continue decides the breakpoint row, not the run's continue", () => {
    current = conversationOf("waiting", [rootTools]);
    const onContinue = vi.fn<(runId: string) => void>();
    const onContinueBreakpoint = vi.fn<(runId: string, interruptId: string) => void>();
    mount({ onContinue, onContinueBreakpoint } as Partial<StoryColumnProps>);
    composer().onContinue();
    expect(onContinueBreakpoint).toHaveBeenCalledTimes(1);
    expect(onContinueBreakpoint).toHaveBeenCalledWith("turn-1", rootTools.id);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("while the breakpoint's Continue is in flight the bar stays paused with Continue busy", () => {
    current = conversationOf("waiting", [rootTools]);
    mount({ continuingRuns: new Set(["turn-1"]), route: { kind: "thread", threadId: "thread", runId: undefined, xray: 0 } });
    expect(composer().phase).toEqual({ kind: "paused", before: "Tools", bridged: true });
    expect(composer().busy).toBe(true);
  });

  it("once the row reads as decided while the run still waits, the bar keeps the pause through the continuing window", () => {
    const decided: StudioInterrupt = { ...rootTools, status: "resolved", updatedAt: iso(3000),
      resolution: { decision: "continue", reason: null, answer: null, actor: "you", resolvedAt: iso(3000), receiptId: "receipt" } };
    let continuing: ReadonlySet<string> = new Set(["turn-1"]);
    current = conversationOf("waiting", [rootTools]);
    host = new ActionHost(() => createElement(StoryColumn, { ...props, continuingRuns: continuing, route: { kind: "thread", threadId: "thread", runId: undefined, xray: 0 } }));
    current = conversationOf("waiting", [decided]);
    host.render();
    expect(composer().phase).toEqual({ kind: "paused", before: "Tools", bridged: true });
    expect(composer().busy).toBe(true);
    continuing = new Set();
    host.render();
    expect(composer().phase).toEqual({ kind: "waiting" });
  });

  it("an open wait beside the breakpoint keeps the waiting bar", () => {
    current = conversationOf("waiting", [rootTools, wait]);
    mount();
    expect(composer().phase).toEqual({ kind: "waiting" });
  });

  it("a waiting run with no rows read keeps the waiting bar", () => {
    current = conversationOf("waiting", []);
    mount();
    expect(composer().phase).toEqual({ kind: "waiting" });
  });

  it("a breakpoint row without its lists keeps the waiting bar", () => {
    current = conversationOf("waiting", [{ ...rootTools, breakpoint: null }]);
    mount();
    expect(composer().phase).toEqual({ kind: "waiting" });
  });

  it("a native paused run keeps the run's own Continue", () => {
    current = conversationOf("paused", [], { pause: { kind: "breakpoint", checkpointId: "cp", before: [], after: [], nextNodeIds: ["final"], reason: "Paused before final." } });
    const onContinue = vi.fn<(runId: string) => void>();
    const onContinueBreakpoint = vi.fn<(runId: string, interruptId: string) => void>();
    mount({ onContinue, onContinueBreakpoint } as Partial<StoryColumnProps>);
    expect(composer().phase).toEqual({ kind: "paused", before: "Final" });
    composer().onContinue();
    expect(onContinue.mock.calls.map(([id]) => id)).toEqual(["turn-1"]);
    expect(onContinueBreakpoint).not.toHaveBeenCalled();
  });
});
