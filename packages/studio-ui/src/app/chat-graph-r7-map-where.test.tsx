// @vitest-environment jsdom
// The map's head says which run it shows: "Turn 1 of 2 (older)" with a Jump to latest, "Turn 2 of 2 (latest)", and a
// branch only where the turn has branches. Below 1280 px the header holds the one Story | Map | History switch, so the
// head keeps Timing alone; and the Graph bar's run label leaves the naming to the head while the map is shown.
import { act } from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { StoryColumnProps } from "../story/StoryColumn.js";
import type { Conversation, ConversationRunRecord } from "../story/useConversation.js";
import { turnsOf } from "../story/turn-model.js";
import { MapHead, type MapHeadProps } from "./MapHead.js";

const state = vi.hoisted(() => ({ conversation: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { pageLink: (hash: string) => hash } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("../drift/ReloadLine.js", () => ({ ReloadLine: () => null }));
vi.mock("../input/useAgentLastInput.js", () => ({ useAgentLastInput: () => undefined }));
vi.mock("../input/Composer.js", () => ({ Composer: () => null }));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: () => null }));
vi.mock("../story/useConversation.js", () => ({ useConversation: () => state.conversation }));
vi.mock("../story/reading-level.js", () => ({
  useReadingLevel: () => ["answers", () => undefined], LEVEL_WORD: { answers: "Answers", steps: "Steps", raw: "Raw" }, nextLevel: () => "answers"
}));
vi.mock("../story/StopAllTurns.js", () => ({ StopAllTurns: () => null }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../story/TurnView.js", () => ({ TurnView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const { StoryColumn } = await import("../story/StoryColumn.js");

const at = "2026-11-16T00:00:00Z";
const view = (id: string): StudioRunView => ({ id, workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Done", supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "router" });
const record = (id: string): ConversationRunRecord => ({ runId: id, status: "succeeded", view: view(id), totals: undefined, decisions: [], live: undefined });
const noop = () => undefined;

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
  vi.unstubAllGlobals();
});

/** What the story says of the run shown: its words and, for an older turn, the latest turn's run. */
function reported(runId: string): { where: string | undefined; latest: string | undefined } {
  const said = { where: undefined as string | undefined, latest: undefined as string | undefined };
  const props: StoryColumnProps = {
    entryId: "router", agent: "Router", purpose: undefined, graph: undefined, schema: null, threadId: "thread_1",
    route: { kind: "entry", entryId: "router", runId, xray: 0 }, live: undefined, canRun: false, agentReading: true, canRetry: true, busy: false, problem: undefined,
    onSend: noop, onCancel: noop, onContinue: noop, onShowRun: noop, onSelectNode: noop, onWhy: noop, onRunChanged: noop,
    onWhere: (where: string | undefined, latest?: string) => { said.where = where; said.latest = latest; }
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<StoryColumn {...props} />));
  return said;
}

const head = (props: Partial<MapHeadProps>) => (
  <MapHead back={undefined} where="Turn 1 of 2 (older)" preview={false} timing={{ shown: false, toggle: noop }} history={{ shown: false, toggle: noop }}
    mode={undefined} closeSheet={undefined} side={null} {...props} />
);

describe("the map head names the run it shows", () => {
  it("says an older turn is the first of two, older, and names the latest turn's run", () => {
    const said = reported("run_1");
    expect(said.where === "Turn 1 of 2 (older)", `an older turn reads "Turn 1 of 2 (older)" (got ${JSON.stringify(said.where?.length)} chars)`).toBe(true);
    expect(said.latest === "run_2", "the latest turn's run is offered to jump to").toBe(true);
  });

  it("says the latest turn is the latest, with no Branch 1 for a turn without branches and nothing to jump to", () => {
    const said = reported("run_2");
    expect(said.where === "Turn 2 of 2 (latest)", "the latest turn reads \"Turn 2 of 2 (latest)\"").toBe(true);
    expect(said.where?.includes("Branch") === false, "no Branch for a turn with one run").toBe(true);
    expect(said.latest === undefined, "no latest to jump to").toBe(true);
  });

  it("offers Jump to latest beside an older turn, which selects the latest turn", () => {
    const latest = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    act(() => root!.render(head({ latest })));
    const jump = host.querySelector<HTMLButtonElement>('[data-testid="map-latest"]');
    expect(jump !== null && jump.textContent === "Jump to latest", "a Jump to latest button").toBe(true);
    act(() => jump!.click());
    expect(latest).toHaveBeenCalledTimes(1);
    act(() => root!.render(head({ latest: undefined })));
    expect(host.querySelector('[data-testid="map-latest"]') === null, "no Jump to latest on the latest turn").toBe(true);
  });
});

describe("one Story | Map | History switch", () => {
  it("keeps Timing alone in the map head while the header holds Story | Map | History", () => {
    const doc = new DOMParser().parseFromString(renderToStaticMarkup(head({ headerViews: true })), "text/html");
    expect(doc.querySelector('[data-testid="map-timing-toggle"]') !== null, "Timing stays reachable").toBe(true);
    expect(doc.querySelector('[data-testid="map-view-map"]') === null, "no second Map choice").toBe(true);
    expect(doc.querySelector('[data-testid="map-history-tab"]') === null, "no second History choice").toBe(true);
    expect(doc.querySelector('[data-testid="map-timing-toggle"]')!.tagName === "BUTTON", "Timing is a Tab stop (a button)").toBe(true);
  });

  it("keeps Map | Timing | History in the head where the header has no switch (1280 px and wider)", () => {
    const doc = new DOMParser().parseFromString(renderToStaticMarkup(head({})), "text/html");
    expect(doc.querySelectorAll('[role="radio"]').length).toBe(3);
  });

  it("leaves the run's name to the map head while the map is shown in Chat's Graph view", () => {
    const css = readFileSync(path.join(process.cwd(), "src/chat/chat.css"), "utf8");
    expect(/\.agent-graph:has\(\.map-pane:not\(\[hidden\]\)\) \.graph-run-label \{ display: none; \}/.test(css), "the bar's run label hides beside the map").toBe(true);
  });
});
