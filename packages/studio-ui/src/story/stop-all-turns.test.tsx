// Stop all: a conversation with two or more queued or running turns offers one call that stops them (POST /studio/v1/runs/cancel).
// Drives the real StoryColumn with real hooks on the Node lifecycle host (presets/actions.test-helpers.ts); data sources are stubbed.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { StoryColumn, type StoryColumnProps } from "./StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "./useConversation.js";
import { turnsOf } from "./turn-model.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const api = vi.hoisted(() => ({ cancelRuns: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined,
  useConnection: () => ({ connection: { pageLink: (hash: string) => hash, call: (fn: (client: typeof api) => unknown) => fn(api) }, gate: { kind: "ready" }, epoch: 1 })
}));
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
vi.mock("./TurnView.js", () => ({ TurnView: () => null }));

const noop = () => undefined;
const changed = vi.fn();
let conversation: Conversation;
let host: ActionHost | undefined;
const record = (runId: string, status: ConversationRunRecord["status"]): ConversationRunRecord =>
  ({ runId, status, view: undefined, totals: undefined, decisions: [], live: undefined });
const have = (...statuses: ConversationRunRecord["status"][]) => {
  const records = statuses.map((status, i) => record(`r${i + 1}`, status));
  conversation = { ready: true, totals: false, turns: turnsOf(records.map((r, i) => ({ id: r.runId, createdMs: i }))), runs: new Map(records.map((r) => [r.runId, r])) };
};
const props: StoryColumnProps = {
  entryId: "router", agent: "Router", purpose: undefined, graph: undefined,
  schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
  threadId: "stop-thread", route: { kind: "entry", entryId: "router", runId: undefined, xray: 0 }, live: undefined,
  canRun: true, canRetry: true, busy: false, problem: undefined,
  onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: changed
};
const mount = (extra: Partial<StoryColumnProps> = {}) => { host = new ActionHost(() => createElement(StoryColumn, { ...props, ...extra })); return host; };
const text = (h: ActionHost, id: string) => renderToStaticMarkup(createElement("div", {}, controls(h.tree, id)[0]));

beforeEach(() => {
  api.cancelRuns.mockReset(); changed.mockClear();
  vi.stubGlobal("document", { activeElement: null, body: {}, querySelector: () => null });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Stop all turns", () => {
  it("Stop all shows when two or more turns of the conversation are queued or running, never for one", () => {
    have("running", "succeeded");
    expect(controls(mount().tree, "stop-all-turns")).toHaveLength(0);
    host!.unmount();
    have("running", "queued");
    const h = mount();
    expect(controls(h.tree, "stop-all-turns")).toHaveLength(1);
    expect(text(h, "stop-all-turns")).toContain("Stop all 2");
    expect(text(h, "stop-all-line")).toContain("2 turns are queued or running in this conversation.");
    h.unmount();
    expect(controls(mount({ threadId: undefined }).tree, "stop-all-turns")).toHaveLength(0);
  });

  it("Stop all cancels the conversation's queued and running turns in one call and keeps saying how many stopped", async () => {
    have("running", "queued", "running");
    api.cancelRuns.mockResolvedValue({ cancelled: ["r1", "r2"], skipped: ["r3"] });
    const h = mount();
    click(h, "stop-all-turns");
    await h.settle();
    expect(api.cancelRuns).toHaveBeenCalledTimes(1);
    expect(api.cancelRuns).toHaveBeenCalledWith({ threadId: "stop-thread", status: "all" });
    expect(changed).toHaveBeenCalled();
    have("succeeded", "succeeded", "succeeded");
    h.render();
    expect(controls(h.tree, "stop-all-turns")).toHaveLength(0);
    expect(text(h, "stop-all-notice")).toContain("Stopped 2 turns. 1 had already finished.");
  });

  it("a refused Stop all says some may already be stopped and reloads the conversation", async () => {
    have("running", "queued");
    api.cancelRuns.mockRejectedValue(new Error("Run r2 is being resolved with a state update; retry the cancel once that settles."));
    const h = mount();
    click(h, "stop-all-turns");
    await h.settle();
    expect(renderToStaticMarkup(createElement("div", {}, controls(h.tree, "stop-all-problem")[0]))).toContain(
      "Couldn&#x27;t stop all the turns: Run r2 is being resolved with a state update; retry the cancel once that settles. Some may already be stopped. Try again, or cancel a turn on its own.");
    expect(changed).toHaveBeenCalled();
    expect(controls(h.tree, "stop-all-turns")).toHaveLength(1);
  });
});
