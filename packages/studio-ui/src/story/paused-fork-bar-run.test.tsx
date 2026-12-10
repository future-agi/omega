// A stopped fork's step view (a phone's step view takes the story's place) offers its own Continue unless the bar under the
// turns holds that fork's Continue. Which run the bar holds comes from the story's own records (onBarRun), never from
// "the conversation's newest run": after a reload a fork of an earlier turn is the newest run, yet the story ends at the
// branch note and the bar holds no Continue. Drives the real StoryColumn on the Node lifecycle host.
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: { pageLink: (hash: string) => hash, call: () => new Promise(() => undefined) }, gate: { kind: "ready" }, epoch: 1 })
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", () => ({ Composer: (props: { phase: { kind: string } }) => createElement("div", { "data-testid": "composer", "data-phase": props.phase.kind }) }));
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

const iso = (ms: number) => new Date(Date.UTC(2026, 10, 25) + ms).toISOString();
const lineage: StudioRunLineage = { relation: "fork", parentRunId: "turn-1", parentCheckpointId: "checkpoint", parentStep: 2,
  rootRunId: "turn-1", editedNodeIds: ["research"], inheritedNodeIds: [], reason: null, createdAt: iso(3000) };
const viewOf = (id: string, status: StudioRunView["status"], ms: number, extra: Partial<StudioRunView> = {}): StudioRunView => ({
  id, workflowId: "nested", traceId: `trace-${id}`, status, createdAt: iso(ms), updatedAt: iso(ms), startedAt: iso(ms), endedAt: null,
  output: null, supersteps: 2, steps: [], checkpoints: [], threadId: "thread", entryId: "nested", ...extra
});
const recordOf = (view: StudioRunView): ConversationRunRecord =>
  ({ runId: view.id, status: view.status, view, totals: undefined, decisions: [], live: undefined });
// Turn 1 at 1 s, Turn 2 (after Turn 1's original) at 2 s, the fork of Turn 1 at 3 s, paused before its next step.
const runs = [recordOf(viewOf("turn-1", "succeeded", 1000)), recordOf(viewOf("turn-2", "succeeded", 2000)),
  recordOf(viewOf("fork", "paused", 3000, { lineage, pause: { kind: "breakpoint", checkpointId: "checkpoint", before: [], after: [], nextNodeIds: ["final"], reason: "Paused before final." } }))];
const conversation: Conversation = {
  ready: true, totals: false, runs: new Map(runs.map((item) => [item.runId, item])),
  turns: turnsOf([{ id: "turn-1", createdMs: 1000 }, { id: "turn-2", createdMs: 2000 },
    { id: "fork", createdMs: 3000, parentRunId: "turn-1", relation: "fork", editedNodeIds: ["research"], parentStep: 2 }])
};
const onlyFork: Conversation = {
  ready: true, totals: false, runs: new Map([runs[0]!, runs[2]!].map((item) => [item.runId, item])),
  turns: turnsOf([{ id: "turn-1", createdMs: 1000 },
    { id: "fork", createdMs: 3000, parentRunId: "turn-1", relation: "fork", editedNodeIds: ["research"], parentStep: 2 }])
};
let current: Conversation = conversation;
const noop = () => undefined;
let host: ActionHost | undefined;
const props: StoryColumnProps = {
  entryId: "nested", agent: "Nested", purpose: undefined, graph: undefined, schema: null, threadId: "thread",
  route: { kind: "entry", entryId: "nested", runId: "fork", nodeId: "final", xray: 0 }, live: undefined,
  canRun: true, canRetry: true, busy: false, problem: undefined, replaced: createElement("div"),
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
};

beforeEach(() => {
  current = conversation;
  vi.stubGlobal("document", { activeElement: null, body: {}, querySelector: () => null });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop,
    getSelection: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("which run's Continue the bar under the turns holds, for a stopped fork's step view", () => {
  it("the bar holds no Continue for a paused fork when the story ends at a branch note", () => {
    const spy = vi.fn<(runId: string | undefined) => void>();
    host = new ActionHost(() => createElement(StoryColumn, { ...props, onBarRun: spy }));
    expect(spy, "the story reports which run the bar continues").toHaveBeenCalled();
    expect(spy, "a story ending at a branch note continues no run from its bar").toHaveBeenLastCalledWith(undefined);
  });

  it("the bar holds the paused fork's Continue when the fork is the last turn", () => {
    current = onlyFork;
    const spy = vi.fn<(runId: string | undefined) => void>();
    host = new ActionHost(() => createElement(StoryColumn, { ...props, onBarRun: spy }));
    expect(spy, "the bar continues the paused last turn").toHaveBeenLastCalledWith("fork");
  });
});
