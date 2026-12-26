// A fork made on an earlier turn and not continued yet, read back after a reload: the page keeps nothing from before, so
// Continue comes from the run record alone (paused, with its lineage). The next turn continued the original branch, so
// the story ends at the branch note and the composer offers no Continue: the paused fork's own turn offers it.
// Drives the real StoryColumn and TurnView on the Node lifecycle host (presets/actions.test-helpers.ts).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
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
vi.mock("./useConversation.js", () => ({ useConversation: () => conversation }));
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
const noop = () => undefined;
const proceed = vi.fn<(runId: string) => void>();
let host: ActionHost | undefined;
const props: StoryColumnProps = {
  entryId: "nested", agent: "Nested", purpose: undefined, graph: undefined, schema: null, threadId: "thread",
  route: { kind: "entry", entryId: "nested", runId: "fork", xray: 0 }, live: undefined,
  canRun: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: proceed, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
};
const html = (h: ActionHost) => renderToStaticMarkup(createElement("div", {}, ...[h.tree].flat()));

beforeEach(() => {
  proceed.mockReset();
  vi.stubGlobal("document", { activeElement: null, body: {}, querySelector: () => null });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop,
    getSelection: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a paused fork read back after a reload", () => {
  it("offers Continue on the fork's own turn when the next turn is on another branch, and never says Continue below", () => {
    host = new ActionHost(() => createElement(StoryColumn, props));
    // The story stops at the branch note, whose bar is for sending a message on that branch.
    expect(controls(host.tree, "branch-note")).toHaveLength(1);
    expect(controls(host.tree, "open-branch")).toHaveLength(1);
    const continues = controls(host.tree, "run-action");
    expect(continues).toHaveLength(1);
    expect(continues[0]!.props.disabled).not.toBe(true);
    expect(html(host)).not.toContain("Continue below");
    click(host, "run-action");
    expect(proceed.mock.calls.map(([id]) => id)).toEqual(["fork"]);
  });
});
