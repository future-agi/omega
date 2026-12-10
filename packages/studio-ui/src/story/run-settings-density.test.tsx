// Covers the supplied DENS-r1 prerequisite through the real StoryColumn and Composer, with data sources stubbed.
// New tests are written before DENS2's header change; RED on the original StoryColumn is for cloud execution.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import type { TurnViewProps } from "./TurnView.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import type { TurnAction } from "./turn-actions.js";
import { turnsOf } from "./turn-model.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { pageLink: (hash: string) => hash } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("./useConversation.js", () => ({ useConversation: () => conversation }));
vi.mock("./reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined], LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("./useVersionKeys.js", () => ({ useVersionKeys: () => undefined }));
vi.mock("./useStoryFollow.js", () => ({
  useStoryFollow: () => ({ onScroll: () => undefined, follow: () => undefined, newSteps: 0, following: () => true }), waitingCard: () => null
}));
vi.mock("./TurnView.js", () => ({ TurnView: ({ actions }: TurnViewProps) => {
  received = actions ?? [];
  return <button type="button" data-testid="turn-menu">More for this turn</button>;
} }));

const runId = "density-run";
const noop = () => undefined;
const settings = vi.fn();
const record: ConversationRunRecord = { runId, status: "succeeded", view: undefined, totals: undefined, decisions: [], live: undefined };
let conversation: Conversation;
let received: readonly TurnAction[] = [];
let width = 1024;
const keptAction: TurnAction = { id: "record", label: "Run record", group: "turn", select: noop };
const props: StoryColumnProps = {
  entryId: "router", agent: "Router", purpose: undefined, graph: undefined,
  schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
  threadId: "density-thread", route: { kind: "entry", entryId: "router", runId, xray: 0 }, live: undefined,
  canRun: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop,
  onRunSettings: settings, turnActions: [keptAction]
};
const render = (extra: Partial<StoryColumnProps> = {}) => renderToStaticMarkup(<StoryColumn {...props} {...extra} />);
const settingItems = () => received.filter((action) => action.id === "run-settings");

beforeEach(() => {
  width = 1024; received = []; settings.mockClear();
  conversation = { ready: true, totals: false, turns: turnsOf([{ id: runId, createdMs: 0 }]), runs: new Map([[runId, record]]) };
  vi.stubGlobal("window", { matchMedia: (query: string) => ({
    matches: width >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? Infinity),
    addEventListener: noop, removeEventListener: noop
  }) });
});
afterEach(() => vi.unstubAllGlobals());

describe("Run settings density prerequisite", () => {
  it.each([390, 1024, 1279])("at %i folds Run settings into the existing turn menu, keeping Send primary", (at) => {
    width = at;
    const html = render();
    expect(html).not.toContain('data-testid="run-settings-open"');
    expect(html).toContain('data-testid="turn-menu"');
    expect(html).toMatch(/<button[^>]*data-variant="primary"[^>]*data-testid="run-submit"/);
    expect(settingItems()).toHaveLength(1);
    expect(settingItems()[0]).toMatchObject({ label: "Run settings", group: "agent" });
    settingItems()[0]!.select(runId);
    expect(settings).toHaveBeenCalledTimes(1);
    expect(received).toContain(keptAction);
  });

  it.each([1280, 1440])("at %i keeps the footer settings and does not duplicate its menu item", (at) => {
    width = at;
    expect(render()).toContain('data-testid="run-settings-open"');
    expect(settingItems()).toHaveLength(0);
  });

  it("at 1024 keeps settings reachable while the step view replaces the turn menu", () => {
    const html = render({ replaced: <div data-testid="step-view">A step</div> });
    expect(html).toContain('data-testid="run-settings-open"');
    expect(html).toContain('data-testid="run-submit"');
    expect(html).not.toContain('data-testid="input-mode"');
    expect(settingItems()).toHaveLength(0);
  });

  it("at 390 keeps footer settings before the first turn exists", () => {
    width = 390;
    conversation = { ...conversation, turns: [], runs: new Map() };
    const html = render({ route: { kind: "entry", entryId: "router", runId: undefined, xray: 0 } });
    expect(html).toContain('data-testid="run-settings-open"');
    expect(html).toContain('data-testid="run-submit"');
    expect(settingItems()).toHaveLength(0);
  });

  it("does not invent settings when the workspace has no settings action", () => {
    expect(render({ onRunSettings: undefined })).not.toContain('data-testid="run-settings-open"');
    expect(settingItems()).toHaveLength(0);
    expect(received).toContain(keptAction);
  });

  it.each(["running", "waiting", "paused"] as const)("does not offer next-turn settings while %s", (status) => {
    conversation = { ...conversation, runs: new Map([[runId, { ...record, status }]]) };
    const html = render();
    expect(html).not.toContain('data-testid="run-settings-open"');
    expect(settingItems()).toHaveLength(0);
    expect(html).toContain(status === "waiting" ? 'data-testid="run-stop"' : 'data-testid="run-action"');
  });
});
