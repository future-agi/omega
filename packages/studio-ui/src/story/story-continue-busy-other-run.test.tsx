// StoryColumn marks a turn's Continue busy when continuingRuns holds that turn's run id, without disabling unrelated turns.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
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
const viewOf = (id: string, status: StudioRunView["status"], ms: number): StudioRunView => ({
  id, workflowId: "nested", traceId: `trace-${id}`, status, createdAt: iso(ms), updatedAt: iso(ms), startedAt: iso(ms), endedAt: null,
  output: null, supersteps: 2, steps: [], checkpoints: [], threadId: "thread", entryId: "nested"
});
const recordOf = (view: StudioRunView): ConversationRunRecord =>
  ({ runId: view.id, status: view.status, view, totals: undefined, decisions: [], live: undefined });
const runs = [
  recordOf(viewOf("turn-1", "paused", 1000)),
  recordOf(viewOf("turn-2", "paused", 2000)),
  recordOf(viewOf("turn-3", "succeeded", 3000))
];
const conversation: Conversation = {
  ready: true, totals: false, runs: new Map(runs.map((item) => [item.runId, item])),
  turns: turnsOf([{ id: "turn-1", createdMs: 1000 }, { id: "turn-2", createdMs: 2000 }, { id: "turn-3", createdMs: 3000 }])
};
const noop = () => undefined;
let host: ActionHost | undefined;
const baseProps = (runId: string, busy: boolean, continuingRuns?: ReadonlySet<string>): StoryColumnProps => ({
  entryId: "nested", agent: "Nested", purpose: undefined, graph: undefined, schema: null, threadId: "thread",
  route: { kind: "thread", threadId: "thread", runId, xray: 0 }, live: undefined,
  canRun: true, canRetry: true, busy, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, continuingRuns, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop
});

beforeEach(() => {
  vi.stubGlobal("document", { activeElement: null, body: {}, querySelector: () => null });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop,
    getSelection: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("StoryColumn continueBusy for continuingRuns", () => {
  it("disables Continue on a non-shown turn in continuingRuns without disabling the shown turn", () => {
    host = new ActionHost(() => createElement(StoryColumn, baseProps("turn-1", false, new Set(["turn-2"]))));
    const buttons = controls(host.tree, "run-action");
    expect(buttons).toHaveLength(2);

    expect(buttons[0]!.props.disabled).toBe(false);
    expect((buttons[0]!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(false);
    expect(renderToStaticMarkup(buttons[0]!)).toContain('aria-busy="false"');
    expect(renderToStaticMarkup(buttons[0]!)).not.toContain("disabled");

    expect(buttons[1]!.props.disabled).toBe(true);
    expect((buttons[1]!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);
    expect(renderToStaticMarkup(buttons[1]!)).toContain('aria-busy="true"');
    expect(renderToStaticMarkup(buttons[1]!)).toContain("disabled");
  });

  it("disables Continue on the shown turn when continuingRuns holds only the shown run id", () => {
    host = new ActionHost(() => createElement(StoryColumn, baseProps("turn-1", false, new Set(["turn-1"]))));
    const buttons = controls(host.tree, "run-action");
    expect(buttons).toHaveLength(2);

    expect(buttons[0]!.props.disabled).toBe(true);
    expect((buttons[0]!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);
    expect(renderToStaticMarkup(buttons[0]!)).toContain('aria-busy="true"');
    expect(renderToStaticMarkup(buttons[0]!)).toContain("disabled");

    expect(buttons[1]!.props.disabled).toBe(false);
    expect((buttons[1]!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(false);
    expect(renderToStaticMarkup(buttons[1]!)).toContain('aria-busy="false"');
    expect(renderToStaticMarkup(buttons[1]!)).not.toContain("disabled");
  });

  it("disables the other turn when the second turn is shown and continuingRuns holds the first", () => {
    host = new ActionHost(() => createElement(StoryColumn, baseProps("turn-2", false, new Set(["turn-1"]))));
    const buttons = controls(host.tree, "run-action");
    expect(buttons).toHaveLength(2);

    expect(buttons[0]!.props.disabled).toBe(true);
    expect((buttons[0]!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);
    expect(buttons[1]!.props.disabled).toBe(false);
    expect((buttons[1]!.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(false);
  });

  it("combines busy on the shown turn with continuingRuns on another turn", () => {
    host = new ActionHost(() => createElement(StoryColumn, baseProps("turn-1", true, new Set(["turn-2"]))));
    const buttons = controls(host.tree, "run-action");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.props.disabled).toBe(true);
      expect((button.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);
    }
  });
});
