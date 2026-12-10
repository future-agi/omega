// A broken entry offers nothing that cannot work. While an entry's file does not load, omega dev refuses a run, a try, a
// rerun, a fork and a Continue of it. A task tree's and a society's screen offered Run all the same and opened their input
// panel by themselves, and with a past run open their run bar offered New run, Continue and Run again and said nothing of
// the file; an agent's chat blamed a missing createOmega export; a past turn's ⋯ offered Run this turn again, its step
// Replay from here and Edit output and continue (and a link kept the fork editor open), and an earlier stopped turn its
// own Continue; Try this call showed until the entry's read said the file was broken; and the map's calm line could name
// another file than the cause card beside it. A waiting approval's card still offered Approve and Reject (omega dev
// refuses them while the file does not load), the step's ⋯ Change settings…, the Tests sheet said the agent must "run
// here" without naming the file, a tree's or a society's run bar said why in one place before a run and another with one
// open, and an earlier stopped turn of an entry that loads offered its Continue only once the screen's own read landed.
// Every screen now says why in the workflow screen's own words (the cause card, failure/CannotRunBar.tsx), offers only
// what omega dev would do, and goes by the page's last read from the first frame.
//
// The screens are called under a server render, as app/ux-broken-entry-names.test.tsx calls them, and what they would
// draw is read from the elements they return (and, for the cause card, the chat, the run bar, a step and a turn, drawn).

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntry, StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { ChatScreen } from "../chat/ChatScreen.js";
import { ChatView, type ChatViewProps } from "../chat/ChatView.js";
import { CodeEditor } from "../editor/CodeEditor.js";
import { CannotRunBar, type CannotRunBarProps } from "../failure/CannotRunBar.js";
import { LazyForkPanel } from "../fork/lazy-fork-panel.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "../graph/map-test-runs.js";
import { StepView, type StepViewProps } from "../inspector/StepView.js";
import { DecisionCard, type DecisionCardProps } from "../interrupts/DecisionCard.js";
import { NodeSettings } from "../presets/NodeSettings.js";
import type { EntryRoute, GraphRoute } from "../router/routes.js";
import { RunBar, type RunBarProps } from "../run/RunBar.js";
import { runFromView, type RunModel } from "../run/run-model.js";
import { SocietyCanvas } from "../society/SocietyCanvas.js";
import { SocietyEntryView } from "../society/SocietyEntryView.js";
import { StepPanel } from "../state/StepPanel.js";
import { StoryColumn, type StoryColumnProps } from "../story/StoryColumn.js";
import type { TurnAction } from "../story/turn-actions.js";
import { turnsOf } from "../story/turn-model.js";
import { TurnView, type TurnViewProps } from "../story/TurnView.js";
import type { Conversation, ConversationRunRecord } from "../story/useConversation.js";
import { TaskTreeCanvas } from "../tree/TaskTreeCanvas.js";
import { TreeEntryView } from "../tree/TreeEntryView.js";
import { EntryView, MapReadProblem, TimingView, type EntryViewProps } from "./EntryView.js";
import { STUDIO_PANELS, type MenuItemRegistration } from "./registry.js";
import { testsRunWords, type WorkspaceActionsInput } from "./workspace-actions.js";

// What omega dev answers now: the entry (`GET /entries/{id}`), its graph, the turn shown, the conversation and the store.
const h = vi.hoisted(() => ({
  connection: { api: {}, info: { capabilities: ["call-try"] }, pageLink: (hash: string) => hash },
  epoch: 0,
  entry: undefined as unknown,
  graph: { state: "loading" } as unknown,
  run: undefined as unknown,
  drawer: undefined as unknown,
  conversation: undefined as unknown,
  store: {
    project: { threads: {}, runs: {} }, pending: [] as unknown[], removedRuns: new Set<string>(), decisions: [] as unknown[],
    known: new Set<string>(), ready: true, version: 0
  },
  calls: [] as unknown[],
  // The screen's keys as it last set them (Mod+Enter is `primary`), and how many Continues reached omega dev.
  keys: undefined as { readonly primary: () => void } | undefined,
  continued: 0,
  // What the workspace's ⋯ items and sheets were last built from (the Tests sheet's words come from it).
  workspace: undefined as unknown
}));
// Two columns (the map beside the story, so a step's panel shows), never narrow.
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()),
  useMediaQuery: (query: string) => query === "(min-width: 1280px)",
  useLoad: (key: string) => {
    if (/^(chat-)?entry:/.test(key)) return h.entry === undefined ? { state: "loading" } : { state: "ready", value: h.entry };
    if (key.startsWith("graph:")) return h.graph;
    return { state: "loading" };
  }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection: h.connection, epoch: h.epoch, gate: { kind: "ready" } }),
  useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()),
  useProject: () => h.store,
  useWaiting: () => h.store
}));
vi.mock("../drift/DevEvents.js", async (original) => ({
  ...(await original<typeof import("../drift/DevEvents.js")>()),
  useDevState: () => ({ generation: 1, restarts: [], fullHistory: false })
}));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3_000,
  useRun: () => ({
    model: h.run, gone: undefined, reconnecting: false, problem: undefined, busy: false,
    start: () => undefined, cancel: () => undefined, continueRun: () => { h.continued += 1; }, runAgain: () => undefined, refresh: () => undefined
  })
}));
vi.mock("./useEntryKeys.js", async (original) => ({
  ...(await original<typeof import("./useEntryKeys.js")>()),
  useEntryKeys: (actions: { readonly primary: () => void }) => { h.keys = actions; }
}));
vi.mock("./workspace-actions.js", async (original) => {
  const actual = await original<typeof import("./workspace-actions.js")>();
  return {
    ...actual,
    useWorkspaceActions: (input: Parameters<typeof actual.useWorkspaceActions>[0]) => { h.workspace = input; return actual.useWorkspaceActions(input); }
  };
});
// The drawer open over the map: Timing, when a case asks for it.
vi.mock("./run-drawer.js", async (original) => ({
  ...(await original<typeof import("./run-drawer.js")>()),
  useRunDrawer: () => ({ open: h.drawer, openDrawer: () => undefined, close: () => undefined })
}));
// The conversation the story shows, when a case sets one (its runs as read): otherwise the story's own.
vi.mock("../story/useConversation.js", async (original) => {
  const actual = await original<typeof import("../story/useConversation.js")>();
  return {
    ...actual,
    useConversation: (...args: Parameters<typeof actual.useConversation>) => (h.conversation as Conversation | undefined) ?? actual.useConversation(...args)
  };
});
// Stores a server render cannot subscribe to (no server snapshot), and what reads the server: not this test's.
vi.mock("../presets/usePresets.js", async (original) => ({
  ...(await original<typeof import("../presets/usePresets.js")>()),
  usePresets: () => ({ catalog: undefined, problem: undefined, chosen: null, ref: undefined, choose: () => undefined, write: async () => undefined })
}));
vi.mock("../fork/plan-preview.js", async (original) => ({
  ...(await original<typeof import("../fork/plan-preview.js")>()),
  usePlanPreview: () => undefined
}));
vi.mock("../datasets/useDatasets.js", async (original) => ({
  ...(await original<typeof import("../datasets/useDatasets.js")>()),
  useDatasetList: () => ({ state: "loading" })
}));
vi.mock("../chat/useChat.js", async (original) => ({
  ...(await original<typeof import("../chat/useChat.js")>()),
  useChat: () => ({
    view: undefined, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
// The step's calls as omega dev lists them: the one model call the drafting step made (as the names test has it).
vi.mock("../calls/useNodeCalls.js", () => ({
  useNodeCalls: (runId: string, nodeId: string) => ({
    calls: { runId, nodeId, contentLane: "local", throughSeq: 2, calls: nodeId === "agent" ? h.calls : [], streaming: null }, live: null, problem: undefined
  })
}));
vi.mock("../calls/NodeCalls.js", () => ({ NodeCalls: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));
// "Keep as a test" reads the project's datasets, which a server render cannot: drawn as its link alone, where it shows.
vi.mock("../datasets/AddToDataset.js", async () => {
  const { createElement } = await import("react");
  return { AddToDataset: () => createElement("button", { type: "button", className: "link-button", "data-testid": "dataset-add-open" }, "Keep as a test") };
});

/** omega dev's load error for a syntax error: the file it is in (here, one the entry imports) and its line. */
/** The client entry does not export the load-error type; read it off the entry. */
type StudioEntryLoadError = NonNullable<StudioEntry["loadError"]>;

const syntaxError = (entryId: string, file: string, line: number): StudioEntryLoadError => ({
  code: "module_failed", message: `Entry "${entryId}": ${file}:${line}:7 has a syntax error: Unexpected token \`=\``, hint: null
});
/** The entry as omega dev lists it while its file loads. */
const loaded = (id: string, kind: string, label: string): StudioEntry => ({
  id, kind, label, source: { module: `./entries/${id}.ts`, export: null }, status: "ready", loadError: null, runnable: true, default: false,
  fingerprint: "sha256:x"
});
/** The same entry once its file stops loading: named by its id, with the load error. */
const broken = (id: string, kind: string, error: StudioEntryLoadError): StudioEntry => ({
  ...loaded(id, kind, id), status: "error", loadError: error, runnable: false, fingerprint: null
});

const entryRoute = (entryId: string): EntryRoute => ({ kind: "entry", entryId, runId: undefined, xray: 0 });
const props = (route: GraphRoute, entryId = route.kind === "entry" ? route.entryId : ""): EntryViewProps => ({
  route, entryId, navigate: () => undefined, theme: "light", onThreadChange: () => undefined
});

/** What a screen returns for a route (never drawn: only read); a thread's route names its entry apart. */
function screen(Screen: (entryProps: EntryViewProps) => ReactElement, route: GraphRoute, entryId?: string): ReactElement {
  let shown: ReactElement | undefined;
  function Probe(): null {
    shown = Screen(props(route, entryId));
    return null;
  }
  renderToStaticMarkup(<Probe />);
  if (shown === undefined) throw new Error("The screen did not render");
  return shown;
}

/** Every element in what a screen returns, its children's too. */
function elements(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap((child: ReactNode) => elements(child));
  if (!isValidElement<{ readonly children?: ReactNode }>(node)) return [];
  return [node, ...elements(node.props.children)];
}

/** The props of the first element of `type` in what a screen returns. */
const propsOf = (node: ReactNode, type: unknown): Record<string, unknown> | undefined =>
  elements(node).find((element) => element.type === type)?.props as Record<string, unknown> | undefined;

/** The first element in `node` with this test id. */
const byTestId = (node: ReactNode, testId: string): ReactElement<{ readonly children?: ReactNode }> | undefined =>
  elements(node).find((element) => (element.props as { readonly "data-testid"?: unknown })["data-testid"] === testId) as
    ReactElement<{ readonly children?: ReactNode }> | undefined;

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&quot;/g, "\"").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

const InputPanel = STUDIO_PANELS.find((item) => item.kind === "input")!.Panel;

/** The ids of what the run bar's ⋯ offers. */
const runMenu = (shown: ReactElement) =>
  (propsOf(shown, RunBar)?.menu as ReactElement<{ readonly items: readonly MenuItemRegistration[] }>).props.items.map((item) => item.id);
/** The run bar as drawn (its ⋯ and notes aside). */
const drawnBar = (bar: RunBarProps) => renderToStaticMarkup(<RunBar {...bar} note={null} menu={null} />);
/** What the run bar says about why the entry cannot run now, as drawn in the action's place, if anything. */
const runWhy = (shown: ReactElement) => /data-testid="not-runnable">([^<]*)</.exec(drawnBar(propsOf(shown, RunBar) as unknown as RunBarProps))?.[1]
  ?.replace(/&#x27;/g, "'");
/**
 * Where the run bar says why the entry cannot run now, each time it says it, with its notes drawn too: "status" (beside
 * the run's status) or "action" (the action's place, on the right).
 */
function whyPlaces(shown: ReactElement): readonly string[] {
  const markup = renderToStaticMarkup(<RunBar {...(propsOf(shown, RunBar) as unknown as RunBarProps)} menu={null} />);
  const side = markup.indexOf('class="run-bar-side"');
  return [...markup.matchAll(/data-testid="not-runnable"/g)].map((match) => (match.index < side ? "status" : "action"));
}
/**
 * The run bar's one action as drawn, by its words: Run, Cancel, Continue or New run. Undefined when it draws none at
 * all (a button that is there but cannot be pressed still counts: it is offered).
 */
const barAction = (bar: RunBarProps) => /<button[^>]*data-testid="run-action"[^>]*>(?:<[^>]+>)*\s*([^<]*?)\s*<\/button>/.exec(drawnBar(bar))?.[1];
const screenAction = (shown: ReactElement) => barAction(propsOf(shown, RunBar) as unknown as RunBarProps);

// The weekly summary as it ran while its file loaded: it drafted the summary, then a person approved it.
const WEEKLY = graphDoc(
  [gnode("input", "input"), gnode("agent", "agent", { label: "Draft the weekly summary" }), gnode("approval", "approval", { label: "Policy approval" }),
    gnode("final", "output")],
  [gedge("input", "agent"), gedge("agent", "approval"), gedge("approval", "final")]
);
const PAST_STEPS = [
  step("input", "input", 0, { message: "Summarize my week in three lines" }), step("agent", "agent", 1, { content: "Three lines" }),
  step("approval", "approval", 2, { approved: true }), step("final", "output", 3, "Three lines")
];
const PAST_CHECKPOINTS = [
  checkpoint(0, ["input"], ["input-agent"], ["agent"]),
  checkpoint(1, ["input", "agent"], ["input-agent", "agent-approval"], ["approval"]),
  checkpoint(2, ["input", "agent", "approval"], ["input-agent", "agent-approval", "approval-final"], ["final"]),
  checkpoint(3, ["input", "agent", "approval", "final"], ["input-agent", "agent-approval", "approval-final"], []),
  checkpoint(3, ["input", "agent", "approval", "final"], ["input-agent", "agent-approval", "approval-final"], [], "finished")
];
const PAST_RUN = runFromView(runView("succeeded", PAST_STEPS, PAST_CHECKPOINTS));
// The same turn as omega dev left it when it stopped after the draft (interrupted, its checkpoints kept).
const INTERRUPTED_STEPS = [step("input", "input", 0, { message: "Summarize my week in three lines" }), step("agent", "agent", 1, { content: "Three lines" })];
const INTERRUPTED_CHECKPOINTS = [
  checkpoint(0, ["input"], ["input-agent"], ["agent"]),
  checkpoint(1, ["input", "agent"], ["input-agent", "agent-approval"], ["approval"])
];
const INTERRUPTED_RUN = runFromView(runView("interrupted", INTERRUPTED_STEPS, INTERRUPTED_CHECKPOINTS));
// The drafting step's one model call, as the turn's calls list it.
h.calls = [{
  kind: "model", seq: 2, at: "2026-10-17T10:00:01.500Z",
  call: {
    callId: "model_1", model: "vertex:gemini-3.5-flash", turn: 0, startedAt: "2026-10-17T10:00:01.500Z", durationMs: 400,
    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 }, costUsd: null, toolCalls: [],
    content: {
      promptSource: "step-input", response: "Three lines",
      prompt: [{ role: "system", content: "Summarize the week in three lines." }, { role: "user", content: "Summarize my week in three lines" }]
    }
  }
}];

const WEEKLY_ERROR = syntaxError("weekly", "entries/weekly-tools.ts", 42);
const goodWeekly = () => { h.entry = loaded("weekly", "workflow", "Weekly summary"); h.graph = { state: "ready", value: WEEKLY }; };
const brokenWeekly = () => {
  h.entry = broken("weekly", "workflow", WEEKLY_ERROR);
  h.graph = { state: "failed", message: `Entry "weekly" failed to load: ${WEEKLY_ERROR.message}` };
};
const AT_STEP: GraphRoute = { kind: "entry", entryId: "weekly", runId: "run_1", xray: 0, nodeId: "agent" };
const AT_TURN: GraphRoute = { kind: "entry", entryId: "weekly", runId: "run_1", xray: 0 };

/** The step view the workspace shows in the turns' place (the story column's `replaced`). */
function stepViewOf(shown: ReactElement): ReactElement<StepViewProps> {
  const replaced = propsOf(shown, StoryColumn)?.replaced;
  if (!isValidElement<StepViewProps>(replaced) || replaced.type !== StepView) throw new Error("No step view in the turns' place");
  return replaced;
}
/** What takes the turns' place, by its kind: the step view, the fork editor (its lazy panel), or nothing (the turns show). */
function inTurnsPlace(shown: ReactElement): "step view" | "fork editor" | "turns" | "other" {
  const replaced = propsOf(shown, StoryColumn)?.replaced;
  if (replaced === undefined) return "turns";
  if (!isValidElement(replaced)) return "other";
  return replaced.type === StepView ? "step view" : replaced.type === LazyForkPanel ? "fork editor" : "other";
}
/** The ids of what a turn's ⋯ offers. */
const turnActions = (shown: ReactElement) => ((propsOf(shown, StoryColumn)?.turnActions ?? []) as readonly TurnAction[]).map((item) => item.id);

/** A run of the conversation as the story reads it. */
const record = (view: StudioRunView): ConversationRunRecord => ({ runId: view.id, status: view.status, view, totals: undefined, decisions: [], live: undefined });
// Two turns of one conversation: omega dev stopped the first after its draft (interrupted, kept), the second ran through.
const STOPPED_VIEW = runView("interrupted", INTERRUPTED_STEPS, INTERRUPTED_CHECKPOINTS, { id: "run_a", entryId: "weekly" });
const DONE_VIEW = runView("succeeded", PAST_STEPS, PAST_CHECKPOINTS, { id: "run_b", entryId: "weekly" });
const TWO_TURNS: Conversation = {
  turns: turnsOf([{ id: "run_a", createdMs: 1 }, { id: "run_b", createdMs: 2 }]),
  runs: new Map([["run_a", record(STOPPED_VIEW)], ["run_b", record(DONE_VIEW)]]),
  ready: true, totals: false
};

/** The turns the story draws for the workspace's story column (its TurnView elements, with the props it gives them). */
function turnsOfStory(shown: ReactElement): ReactElement<TurnViewProps>[] {
  const column = propsOf(shown, StoryColumn) as unknown as StoryColumnProps;
  let story: ReactElement | undefined;
  function Probe(): null {
    story = StoryColumn(column);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return elements(story).filter((element): element is ReactElement<TurnViewProps> => element.type === TurnView);
}
/** Where an earlier turn says it stopped, and the action beside it (by its words), as the turn draws it. */
function stoppedLine(turn: ReactElement<TurnViewProps>): { readonly said: boolean; readonly action: string | undefined } {
  const line = byTestId(TurnView(turn.props), "turn-stopped");
  const action = byTestId(line?.props.children, "run-action")?.props.children;
  return { said: line !== undefined, action: typeof action === "string" ? action : undefined };
}

/** A decision the turn waits on, as omega dev lists it: the policy approval, or a tool call the drafting step makes. */
const waitingOn = (id: string, kind: "approval" | "tool", nodeId: string): StudioInterrupt => ({
  id, runId: "run_w", threadId: "th_1", entryId: "weekly", workflowId: "weekly", kind, nodeId, label: kind === "tool" ? "send_summary" : "Policy approval",
  key: id, checkpointId: "cp1after_superstep", reason: kind === "tool" ? "destructive" : "Check the summary before it goes out.",
  input: kind === "tool" ? { to: "team@example.com" } : null, answerSchema: null, breakpoint: null,
  tool: kind === "tool" ? { toolName: "send_summary", callId: "call_1", inputSchema: null, tag: "destructive", risk: null } : null,
  decisions: ["approve", "reject"], status: "pending", createdAt: "2026-10-17T10:00:02.000Z", updatedAt: "2026-10-17T10:00:02.000Z", expiresAt: null,
  resolution: null
});
const APPROVAL = waitingOn("ask_approval", "approval", "approval");
const TOOL_CALL = waitingOn("ask_tool", "tool", "agent");
// One turn that waits for a person: its draft is done, and the policy approval and a tool call both wait on it.
const WAITING_VIEW = runView("waiting", INTERRUPTED_STEPS, INTERRUPTED_CHECKPOINTS, { id: "run_w", entryId: "weekly" });
const WAITING_TURN: Conversation = {
  turns: turnsOf([{ id: "run_w", createdMs: 1 }]),
  runs: new Map([["run_w", { ...record(WAITING_VIEW), decisions: [APPROVAL, TOOL_CALL] }]]),
  ready: true, totals: false
};
/** The decision cards a turn draws (its open decision's card: the one Decide picks), as its decisions give them. */
function decisionCards(turn: TurnViewProps): ReactElement<DecisionCardProps>[] {
  const decisions = elements(TurnView(turn)).find((element) => {
    const given = element.props as Record<string, unknown>;
    return "decisions" in given && "onChoose" in given;
  });
  if (decisions === undefined || typeof decisions.type !== "function") throw new Error("The turn draws no decisions");
  const drawn = (decisions.type as (given: unknown) => ReactNode)(decisions.props);
  return elements(drawn).filter((element): element is ReactElement<DecisionCardProps> => element.type === DecisionCard);
}
/** What takes the turns' place, by the component that draws it (undefined: the turns show). */
const replacedType = (shown: ReactElement) => {
  const replaced = propsOf(shown, StoryColumn)?.replaced;
  return isValidElement(replaced) ? replaced.type : undefined;
};

beforeEach(() => {
  // Each case is its own accepted key: nothing one kept is seen by another (story/agent-name.ts keys by it).
  h.epoch += 1;
  h.entry = undefined;
  h.graph = { state: "loading" };
  h.run = undefined;
  h.drawer = undefined;
  h.conversation = undefined;
  h.connection.info.capabilities = ["call-try"];
  h.keys = undefined;
  h.continued = 0;
  h.workspace = undefined;
});

describe("a broken entry offers nothing that cannot work", () => {
  it("a broken task tree or society entry does not offer Run, does not open its input panel, and says why", () => {
    for (const [Screen, Canvas, entryId, kind, named] of [
      [TreeEntryView, TaskTreeCanvas, "plan", "tree", "Trip planner"], [SocietyEntryView, SocietyCanvas, "council", "society", "Review council"]
    ] as const) {
      const at = entryRoute(entryId);
      // While its file loads: before a run the input panel is open by itself, and it holds Run.
      h.entry = loaded(entryId, kind, named);
      const good = screen(Screen, at);
      expect(propsOf(good, InputPanel), `${kind} screen while its file loads`).toBeDefined();
      expect(propsOf(good, RunBar)?.notRunnable).toBeUndefined();
      expect(propsOf(good, Canvas)).toBeDefined();
      expect(propsOf(good, CannotRunBar)).toBeUndefined();

      // Its file stops loading (a syntax error in a file it imports): omega dev would refuse a run.
      const error = syntaxError(entryId, `entries/${entryId}-tools.ts`, 12);
      h.entry = broken(entryId, kind, error);
      const bad = screen(Screen, at);
      expect(propsOf(bad, InputPanel), `${kind} screen: no input panel opens by itself`).toBeUndefined();
      const bar = propsOf(bad, RunBar)!;
      expect(bar.title).toBe(named);
      // In Run's place, the run bar says why, as the cause card's headline does.
      expect(bar.notRunnable).toBe(`${entryId}-tools.ts doesn't load`);
      const barMarkup = renderToStaticMarkup(<RunBar {...(bar as unknown as RunBarProps)} menu={null} />);
      expect(barMarkup).not.toContain('data-testid="run-action"');
      expect(barMarkup).toContain(`<span class="quiet" data-testid="not-runnable">${entryId}-tools.ts doesn&#x27;t load</span>`);
      // Before a run, the canvas's place is the workflow screen's cause card: the file and the line.
      expect(propsOf(bad, Canvas), `${kind} screen: never "Run the ${kind} to watch it…"`).toBeUndefined();
      const card = propsOf(bad, CannotRunBar)!;
      expect(card.load).toEqual({ error, module: `./entries/${entryId}.ts` });
      const cardMarkup = renderToStaticMarkup(<CannotRunBar {...(card as unknown as CannotRunBarProps)} />);
      expect(cardMarkup).toContain('data-testid="cannot-run" data-cause="code"');
      // What comes back is this screen's own action, Run (in the run bar): never a Send it does not have.
      expect(text(cardMarkup)).toBe(`${entryId}-tools.ts doesn't load Syntax error at line 12: Unexpected token \`=\` `
        + "Run comes back as soon as it loads: this card updates itself when you save the file.");
      expect(cardMarkup).not.toContain("Send");
      expect(elements(bad).some((element) => (element.props as { readonly className?: unknown }).className === "canvas map-problem")).toBe(true);

      // Opened again (the screen reads the entry once more, a moment after the entry screen did): the same, from the
      // first frame, never Run, an input panel that takes focus, or the entry's id, until its own read lands.
      h.entry = undefined;
      const reading = screen(Screen, at);
      expect(propsOf(reading, InputPanel), `${kind} screen while it reads the entry again`).toBeUndefined();
      expect(propsOf(reading, RunBar)?.title).toBe(named);
      expect(propsOf(reading, RunBar)?.notRunnable).toBe(`${entryId}-tools.ts doesn't load`);

      // Fixed (a save): Run and the input panel come back, from the first frame too.
      h.entry = loaded(entryId, kind, named);
      expect(propsOf(screen(Screen, at), InputPanel)).toBeDefined();
      h.entry = undefined;
      const again = screen(Screen, at);
      expect(propsOf(again, InputPanel), `${kind} screen read again after a fix`).toBeDefined();
      expect(propsOf(again, RunBar)?.notRunnable).toBeUndefined();
    }
  });

  it("a broken task tree or society with a past run open offers no Run again, Continue or New run, and says why", () => {
    for (const [Screen, Canvas, entryId, kind, named] of [
      [TreeEntryView, TaskTreeCanvas, "plan", "tree", "Trip planner"], [SocietyEntryView, SocietyCanvas, "council", "society", "Review council"]
    ] as const) {
      // Opened from Recent or the conversations: the thread, at a run of it from while its file loaded.
      const at: GraphRoute = { kind: "thread", threadId: `thread_${entryId}`, runId: "run_1", xray: 0 };
      const ended = runFromView(runView("succeeded", [], [checkpoint(0, [], [], [], "finished")], { entryId }));
      const stopped = runFromView(runView("interrupted", [], [checkpoint(0, [], [], [])], { entryId }));
      const paused = runFromView(runView("paused", [], [checkpoint(0, [], [], [])], { entryId }));
      const running = runFromView(runView("running", [], [checkpoint(0, [], [], [])], { entryId }));
      const error = syntaxError(entryId, `entries/${entryId}-tools.ts`, 12);

      // While its file loads: an ended run offers New run, and ⋯ runs it again; an interrupted one continues (its button,
      // and Mod+Enter).
      h.entry = loaded(entryId, kind, named);
      h.run = ended;
      const good = screen(Screen, at, entryId);
      expect(screenAction(good), `${kind} screen while its file loads`).toBe("New run");
      expect(runMenu(good)).toContain("run-again");
      expect(runWhy(good)).toBeUndefined();
      h.run = stopped;
      expect(screenAction(screen(Screen, at, entryId))).toBe("Continue");
      h.keys!.primary();
      expect(h.continued).toBe(1);

      // Its file stops loading. An interrupted run: omega dev would refuse its Continue, so none is drawn, and Mod+Enter
      // sends none.
      h.entry = broken(entryId, kind, error);
      const bad = screen(Screen, at, entryId);
      expect(propsOf(bad, RunBar)?.title).toBe(named);
      expect(screenAction(bad), `${kind} screen: a broken entry's interrupted run`).toBeUndefined();
      expect(drawnBar(propsOf(bad, RunBar) as unknown as RunBarProps)).not.toContain(">Continue<");
      h.keys!.primary();
      expect(h.continued, `${kind} screen: Mod+Enter on a broken entry's interrupted run`).toBe(1);
      // In the action's place, the run bar says why, as the cause card would: it ran before, so it "no longer loads".
      expect(runWhy(bad)).toBe(`${entryId}-tools.ts no longer loads`);
      // Its ⋯ offers only what shows something: never Run again (a rerun omega dev refuses) or Run options.
      // Evaluators only browses the project registry (read-only on a broken entry), like Memory; Compare saved points
      // only reads recorded checkpoints, of this run or another, and Compare checkpoints across runs reads two runs' checkpoints; Thread state history reads across runs.
      // Runs only lists the project's runs (its delete needs a connected, wider page). Subagents only reads the trace tree.
      expect(runMenu(bad)).toEqual(["events", "memory", "evaluators", "runs", "audit", "trace", "subagents", "compare-checkpoints", "compare-run-checkpoints", "thread-history", "keyed-store", "review", "add-to-queue"]);
      // The past run stays on screen as it ran, with no input panel and no cause card over it.
      expect(propsOf(bad, Canvas)).toBeDefined();
      expect(propsOf(bad, CannotRunBar)).toBeUndefined();
      expect(propsOf(bad, InputPanel)).toBeUndefined();

      // Paused, or ended: no Continue, no New run, no Run again, and the same words in the same place.
      for (const [run, status] of [[paused, "paused"], [ended, "succeeded"]] as const) {
        h.run = run;
        const shown = screen(Screen, at, entryId);
        expect(screenAction(shown), `${kind} screen: a broken entry's ${status} run`).toBeUndefined();
        expect(runMenu(shown)).not.toContain("run-again");
        expect(runWhy(shown)).toBe(`${entryId}-tools.ts no longer loads`);
      }
      // A run that still runs keeps its Cancel (stopping it needs no code), and says why beside it.
      h.run = running;
      const live = screen(Screen, at, entryId);
      expect(screenAction(live)).toBe("Cancel");
      expect(runWhy(live)).toBe(`${entryId}-tools.ts no longer loads`);

      // The run not read yet: the run bar says why in Run's place, and offers nothing.
      h.run = undefined;
      const reading = screen(Screen, at, entryId);
      expect(propsOf(reading, RunBar)?.notRunnable).toBe(`${entryId}-tools.ts no longer loads`);
      expect(screenAction(reading)).toBeUndefined();
      expect(drawnBar(propsOf(reading, RunBar) as unknown as RunBarProps))
        .toContain(`<span class="quiet" data-testid="not-runnable">${entryId}-tools.ts no longer loads</span>`);

      // Fixed (a save): Continue, New run and Run again come back.
      h.entry = loaded(entryId, kind, named);
      h.run = stopped;
      const fixed = screen(Screen, at, entryId);
      expect(screenAction(fixed)).toBe("Continue");
      expect(runMenu(fixed)).toContain("run-again");
      expect(runWhy(fixed)).toBeUndefined();
      h.run = ended;
      expect(screenAction(screen(Screen, at, entryId))).toBe("New run");
      h.continued = 0;
    }
  });

  it("broken entry: no Continue or New run button in RunBar for an ended or paused run", () => {
    const bar = (run: RunModel, notRunnable: string | undefined): RunBarProps => ({
      title: "Trip planner", run, inputOpen: false, busy: false, reconnecting: false, problem: undefined,
      onOpenInput: () => undefined, onCancel: () => undefined, onContinue: () => undefined, onNewRun: () => undefined, notRunnable
    });
    const of = (status: StudioRunView["status"]) => runFromView(runView(status, [], [checkpoint(0, [], [], [])]));
    const why = "plan-tools.ts no longer loads";
    // A run that ended offers New run, one that stopped Continue, while the entry runs.
    for (const [status, action] of [["succeeded", "New run"], ["failed", "New run"], ["cancelled", "New run"], ["paused", "Continue"],
      ["interrupted", "Continue"]] as const) {
      expect(barAction(bar(of(status), undefined)), `a ${status} run of an entry that runs`).toBe(action);
      // Its file does not load (or the server cannot run it): neither is drawn at all, not even one that cannot be pressed.
      const markup = drawnBar(bar(of(status), why));
      expect(markup, `a ${status} run of an entry that cannot run now`).not.toContain('data-testid="run-action"');
      expect(markup).not.toMatch(/>(Continue|New run|Run)<\/button>/);
    }
    // A run that still runs keeps Cancel: stopping it starts nothing.
    expect(barAction(bar(of("running"), why))).toBe("Cancel");
    // A narrow window says nothing of its own: the bar never draws a width notice.
    expect(drawnBar(bar(of("interrupted"), undefined))).not.toContain("narrow-notice");
  });

  it("a broken agent's chat names the file that does not load", () => {
    const at = entryRoute("helper");
    h.entry = loaded("helper", "agent", "Support helper");
    expect((screen(ChatScreen, at).props as ChatViewProps).load).toBeUndefined();

    const error = syntaxError("helper", "entries/helper.ts", 7);
    h.entry = broken("helper", "agent", error);
    const shown = screen(ChatScreen, at);
    expect(shown.type).toBe(ChatView);
    expect((shown.props as ChatViewProps).load).toEqual({ error, module: "./entries/helper.ts" });
    const markup = renderToStaticMarkup(shown);
    // The composer's place is the cause card, centred in the message box's frame: the file and the line, never createOmega.
    expect(markup).toContain('<div class="chat-composer"><section class="composer composer-bar code-not-loading" data-testid="cannot-run" data-cause="code"');
    expect(text(markup)).toContain("helper.ts doesn't load Syntax error at line 7: Unexpected token `=`");
    expect(markup).not.toContain("createOmega");
    expect(markup).not.toContain('data-testid="chat-unavailable"');
    expect(markup).not.toContain('role="alert"');
    // Nothing to send it with, and its heading keeps its name.
    expect(markup).not.toContain('data-testid="chat-composer"');
    expect(markup).toContain('<h1 class="run-title" title="Support helper">Support helper</h1>');
    // A conversation of it opened (it ran then): it "no longer loads", from the first frame, before its transcript is read.
    const thread = renderToStaticMarkup(screen(ChatScreen, { kind: "thread", threadId: "thread_helper", runId: undefined, xray: 0 }, "helper"));
    expect(text(thread)).toContain("helper.ts no longer loads Syntax error at line 7");

    // An agent whose file loads but exports no app still says what is missing: there, that is the real cause.
    h.entry = { ...loaded("helper", "agent", "Support helper"), runnable: false };
    const noApp = renderToStaticMarkup(screen(ChatScreen, at));
    expect(noApp).toContain('data-testid="chat-unavailable"');
    expect(noApp).toContain("createOmega");
    expect(noApp).not.toContain('data-testid="cannot-run"');
  });

  it("past turns of a broken entry offer no Run this turn again, Replay from here or Edit output", () => {
    h.run = PAST_RUN;
    // While its file loads: a turn's ⋯ runs it again, and its step can be edited and continued, replayed or kept as a test.
    goodWeekly();
    const good = screen(EntryView, AT_STEP);
    expect(turnActions(good)).toContain("run-again");
    const goodStep = stepViewOf(good);
    expect(goodStep.props.readOnly).toBe(false);
    const goodMarkup = renderToStaticMarkup(goodStep);
    expect(goodMarkup).toContain('data-testid="node-fork-edit"');
    expect(goodMarkup).toContain('data-testid="node-fork-replay"');
    expect(goodMarkup).toContain('data-testid="dataset-add-open"');
    // A step's own panel, beside the map, offers its Replay from here then too.
    const goodPanel = screen(EntryView, { ...AT_TURN, step: 2, tab: "state" });
    expect(propsOf(goodPanel, StepPanel)?.readOnly).toBe(false);
    // And a link to Edit output and continue, or to Replay from here, opens the fork editor in the turns' place.
    expect(inTurnsPlace(screen(EntryView, { ...AT_STEP, step: 2, tab: "fork" }))).toBe("fork editor");
    expect(inTurnsPlace(screen(EntryView, { ...AT_TURN, step: 1, tab: "fork" }))).toBe("fork editor");

    // Its file stops loading: omega dev refuses a rerun and a fork, so neither is offered.
    brokenWeekly();
    const bad = screen(EntryView, AT_STEP);
    const actions = turnActions(bad);
    expect(actions).not.toContain("run-again");
    expect(actions).not.toContain("new-conversation");
    // What only shows something stays: the turn's run record and its timing.
    expect(actions).toEqual(expect.arrayContaining(["record", "timing"]));
    const badMarkup = renderToStaticMarkup(stepViewOf(bad));
    // The step keeps its name and its calls, and offers neither fork.
    expect(badMarkup).toContain("<span>Draft the weekly summary</span>");
    expect(badMarkup).toContain('data-testid="step-view-calls"');
    expect(badMarkup).not.toContain('data-testid="node-fork-');
    expect(text(badMarkup)).not.toMatch(/Replay from here|Edit output and fork|Try this call|Run this turn again/);
    expect(propsOf(screen(EntryView, { ...AT_TURN, step: 2, tab: "state" }), StepPanel)?.readOnly).toBe(true);
    // A link (or Back) to the fork editor opens the step it names instead, or the turns for a replay: never an editor whose
    // Preview, Fork and Replay omega dev would refuse.
    const forkLink = screen(EntryView, { ...AT_STEP, step: 2, tab: "fork" });
    expect(inTurnsPlace(forkLink)).toBe("step view");
    expect(stepViewOf(forkLink).props.nodeId).toBe("agent");
    expect(renderToStaticMarkup(stepViewOf(forkLink))).not.toContain('data-testid="node-fork-');
    expect(inTurnsPlace(screen(EntryView, { ...AT_TURN, step: 1, tab: "fork" }))).toBe("turns");
    // Saved and fixed, the same link opens the fork editor again.
    goodWeekly();
    expect(inTurnsPlace(screen(EntryView, { ...AT_STEP, step: 2, tab: "fork" }))).toBe("fork editor");

    // A turn omega dev interrupted: Mod+Enter continues it while the file loads, and does nothing once it does not.
    h.run = INTERRUPTED_RUN;
    goodWeekly();
    screen(EntryView, AT_TURN);
    h.keys!.primary();
    expect(h.continued).toBe(1);
    brokenWeekly();
    screen(EntryView, AT_TURN);
    h.keys!.primary();
    expect(h.continued, "Mod+Enter on a broken entry's interrupted turn").toBe(1);
  });

  it("broken entry: a past step still offers Keep as a test, and no fork action", () => {
    h.run = PAST_RUN;
    // While its file loads: both forks, and Keep as a test.
    goodWeekly();
    const good = stepViewOf(screen(EntryView, AT_STEP));
    expect(good.props.openFork).toBeDefined();
    const goodMarkup = renderToStaticMarkup(good);
    expect(goodMarkup).toContain('data-testid="node-fork-actions"');
    expect(goodMarkup).toContain('data-testid="dataset-add-open"');

    // Its file stops loading: omega dev refuses a fork, so neither Edit output and continue nor Replay from here is offered;
    // Keep as a test reads only the stored run, so it stays, as before the file broke.
    brokenWeekly();
    const bad = stepViewOf(screen(EntryView, AT_STEP));
    expect(bad.props.openFork).toBeUndefined();
    expect(bad.props.readOnly).toBe(false);
    const badMarkup = renderToStaticMarkup(bad);
    expect(badMarkup).not.toContain('data-testid="node-fork-');
    expect(text(badMarkup)).not.toMatch(/Replay from here|Edit output and fork|Try this call/);
    expect(badMarkup).toContain('data-testid="dataset-add-open"');
    expect(text(badMarkup)).toContain("Keep as a test");
    // The same while the screen reads the entry again (the page's last read says it does not load), from the first frame.
    h.entry = undefined;
    const reading = stepViewOf(screen(EntryView, AT_STEP));
    expect(reading.props.openFork).toBeUndefined();
    expect(renderToStaticMarkup(reading)).toContain('data-testid="dataset-add-open"');
  });

  it("broken workflow: an earlier interrupted turn shows no inline Continue", () => {
    // omega dev runs workflows here; the conversation's first turn stopped after its draft, its second ran through.
    h.connection.info.capabilities = ["call-try", "runs"];
    h.conversation = TWO_TURNS;
    const at: GraphRoute = { kind: "entry", entryId: "weekly", runId: "run_b", xray: 0 };
    // While its file loads, the earlier turn says where it stopped, with its own Continue.
    goodWeekly();
    const good = turnsOfStory(screen(EntryView, at));
    expect(good.map((turn) => turn.props.version.runId)).toEqual(["run_a", "run_b"]);
    expect(good[0]!.props.onContinue).toBeDefined();
    expect(stoppedLine(good[0]!)).toEqual({ said: true, action: "Continue" });

    // Its file stops loading: omega dev would refuse that Continue, so none is drawn; the turn still says where it stopped.
    brokenWeekly();
    const bad = turnsOfStory(screen(EntryView, at));
    expect(bad[0]!.props.onContinue).toBeUndefined();
    expect(stoppedLine(bad[0]!)).toEqual({ said: true, action: undefined });
    const drawnLine = renderToStaticMarkup(<div>{byTestId(TurnView(bad[0]!.props), "turn-stopped")}</div>);
    expect(drawnLine).toContain("during this turn. Every finished step is kept.");
    expect(drawnLine).not.toContain('data-testid="run-action"');
    // Opened again while the page's last read says the file does not load: none from the first frame either.
    h.entry = undefined;
    expect(turnsOfStory(screen(EntryView, at))[0]!.props.onContinue).toBeUndefined();
  });

  it("Try this call is not offered while the entry read is pending or the file does not load", () => {
    h.run = PAST_RUN;
    /** What the workspace offers to try: the step view's Try this call (its prop, and drawn), and Timing's. */
    const offers = () => {
      const stepView = stepViewOf(screen(EntryView, AT_STEP));
      h.drawer = { id: "trace", focus: undefined };
      const timing = propsOf(screen(EntryView, AT_TURN), TimingView)?.actions as { readonly tryCall?: unknown } | undefined;
      h.drawer = undefined;
      return {
        canTry: stepView.props.canTry, button: renderToStaticMarkup(stepView).includes('data-testid="step-view-try-call"'),
        timing: timing === undefined ? "no timing" : timing.tryCall !== undefined
      };
    };
    /** Whether the step view offers a fork (Edit output and continue, Replay from here). */
    const forks = () => renderToStaticMarkup(stepViewOf(screen(EntryView, AT_STEP))).includes('data-testid="node-fork-');
    // Never read on this page: nothing says the code loads, so nothing is offered that may go once the read lands.
    h.graph = { state: "ready", value: WEEKLY };
    expect(offers()).toEqual({ canTry: false, button: false, timing: false });
    expect(forks()).toBe(false);
    // While its file loads, both offer it.
    goodWeekly();
    expect(offers()).toEqual({ canTry: true, button: true, timing: true });
    expect(forks()).toBe(true);
    // Opened again (Back to a step's link): the page's last read says the code loads, so all of it shows from the first
    // frame, never late (Try this call sits above the step's calls, which would move down).
    h.entry = undefined;
    expect(offers()).toEqual({ canTry: true, button: true, timing: true });
    expect(forks()).toBe(true);
    // The read lands, the file does not load: none (omega dev refuses a try then).
    brokenWeekly();
    expect(offers()).toEqual({ canTry: false, button: false, timing: false });
    expect(forks()).toBe(false);
    // Opened again while the page's last read says the file does not load: none from the first frame, never one that goes.
    h.entry = undefined;
    expect(offers()).toEqual({ canTry: false, button: false, timing: false });
    expect(forks()).toBe(false);
  });

  it("the map's calm line names the cause card's file", () => {
    // The entry is support.ts; the syntax error is in support-tools.ts, which it imports.
    const error = syntaxError("support", "entries/support-tools.ts", 135);
    h.entry = broken("support", "workflow", error);
    h.graph = { state: "failed", message: `Entry "support" failed to load: ${error.message}` };
    const shown = screen(EntryView, entryRoute("support"));
    const map = propsOf(shown, MapReadProblem)!;
    expect(map.module).toBe("./entries/support.ts");
    expect(map.error).toBe(error);
    const calm = renderToStaticMarkup(<MapReadProblem {...(map as unknown as Parameters<typeof MapReadProblem>[0])} />);
    expect(text(calm)).toBe("The map comes back as soon as support-tools.ts loads.");
    expect(calm).not.toContain('role="alert"');
    // The cause card in the composer's place names that same file.
    const load = propsOf(shown, StoryColumn)?.loadProblem as CannotRunBarProps["load"];
    expect(load).toEqual({ error, module: "./entries/support.ts" });
    const card = text(renderToStaticMarkup(<CannotRunBar load={load} reason={undefined} hadTurns canRetry={false} />));
    expect(card.startsWith("support-tools.ts no longer loads ")).toBe(true);

    // An error that names no file of its own: both name the entry's module.
    const plain: StudioEntryLoadError = { code: "invalid_entry", message: "omega.workflow.json is not valid JSON: Expected ':' at position 272", hint: null };
    expect(text(renderToStaticMarkup(<MapReadProblem message="HTTP 409" module="./omega.workflow.json" error={plain} />)))
      .toBe("The map comes back as soon as omega.workflow.json loads.");
    expect(text(renderToStaticMarkup(<CannotRunBar load={{ error: plain, module: "./omega.workflow.json" }} reason={undefined} hadTurns canRetry={false} />))
      .startsWith("omega.workflow.json no longer loads ")).toBe(true);

    // The graph's refusal can land before the entry's read: the map's place is still loading then, never an alarm that
    // the calm line takes back a moment later.
    h.entry = undefined;
    const reading = screen(EntryView, entryRoute("support"));
    expect(propsOf(reading, MapReadProblem)).toBeUndefined();
    expect(elements(reading).some((element) => (element.props as { readonly className?: unknown }).className === "canvas canvas-loading")).toBe(true);
  });

  it("broken workflow: a waiting approval card keeps its question and draws no Approve or Reject; a tool decision card still draws its buttons", () => {
    h.conversation = WAITING_TURN;
    const at: GraphRoute = { kind: "entry", entryId: "weekly", runId: "run_w", xray: 0 };
    /** The waiting turn's card for one of its decisions (the one shown, as Decide picks it), drawn. */
    const card = (shown: ReactElement, interruptId: string) => {
      const turn = turnsOfStory(shown)[0]!;
      const cards = decisionCards({ ...turn.props, activeDecision: interruptId });
      expect(cards.map((item) => item.props.interrupt.id)).toEqual([interruptId]);
      return { props: cards[0]!.props, markup: renderToStaticMarkup(cards[0]!) };
    };
    // While its file loads: the approval's card asks, with Approve and Reject and their keys.
    goodWeekly();
    const good = card(screen(EntryView, at), APPROVAL.id);
    expect(good.props.blockedFile).toBeUndefined();
    expect(good.markup).toContain('data-testid="decision-approve"');
    expect(good.markup).toContain('data-testid="decision-reject"');
    expect(good.markup).toContain('class="decision-keys quiet"');
    expect(good.markup).not.toContain('data-testid="decision-comes-back"');

    // Its file stops loading: omega dev refuses the approval then (it goes on through the entry's code). The card keeps its
    // question, why it asks and what is being approved; it offers no Approve, Reject, Reason or keys, and says when they
    // come back, naming the file the cause card names (the one with the syntax error, not the entry's own module).
    brokenWeekly();
    const bad = card(screen(EntryView, at), APPROVAL.id);
    expect(bad.props.blockedFile).toBe("weekly-tools.ts");
    const said = text(bad.markup);
    expect(said).toContain("Policy approval needs your approval");
    expect(said).toContain("Waiting for you");
    expect(said).toContain("Check the summary before it goes out.");
    expect(said).toContain("What you are approving (from Draft the weekly summary)");
    expect(said).toContain("Three lines");
    expect(bad.markup).not.toMatch(/data-testid="(decision-approve|decision-reject|decision-reason|approval-form)"/);
    expect(bad.markup).not.toContain('class="decision-keys');
    expect(bad.markup).toContain('<p class="code-not-loading-note quiet" data-testid="decision-comes-back">'
      + "Approve and Reject come back as soon as weekly-tools.ts loads.</p>");
    // The tool call's card is unchanged: its decision goes to the attempt that waits for it, which omega dev still delivers.
    const tool = card(screen(EntryView, at), TOOL_CALL.id);
    expect(tool.props.blockedFile).toBe("weekly-tools.ts");
    expect(text(tool.markup)).toContain("wants to run send_summary");
    expect(tool.markup).toContain('data-testid="decision-approve"');
    expect(tool.markup).toContain('data-testid="decision-reject"');
    expect(tool.markup).not.toContain('data-testid="decision-comes-back"');

    // Opened again while the page's last read says the file does not load: the same, from the first frame.
    h.entry = undefined;
    const reading = card(screen(EntryView, at), APPROVAL.id);
    expect(reading.markup).not.toContain('data-testid="decision-approve"');
    expect(reading.markup).toContain('data-testid="decision-comes-back"');
    // Saved and fixed: Approve and Reject come back.
    goodWeekly();
    expect(card(screen(EntryView, at), APPROVAL.id).markup).toContain('data-testid="decision-approve"');
  });

  it("broken tree or society: the not-runnable reason has one place in the run bar before and during a run", () => {
    for (const [Screen, entryId, kind, named] of [[TreeEntryView, "plan", "tree", "Trip planner"], [SocietyEntryView, "council", "society", "Review council"]] as const) {
      const error = syntaxError(entryId, `entries/${entryId}-tools.ts`, 12);
      const thread: GraphRoute = { kind: "thread", threadId: `thread_${entryId}`, runId: "run_1", xray: 0 };
      const runOf = (status: StudioRunView["status"]) =>
        runFromView(runView(status, [], [checkpoint(0, [], [], [], status === "succeeded" ? "finished" : "after_superstep")], { entryId }));
      h.entry = loaded(entryId, kind, named);
      h.run = undefined;
      expect(whyPlaces(screen(Screen, entryRoute(entryId))), `${kind} screen while its file loads`).toEqual([]);

      // Its file stops loading. Before a run: why, in Run's place, once.
      h.entry = broken(entryId, kind, error);
      expect(whyPlaces(screen(Screen, entryRoute(entryId))), `${kind} screen before a run`).toEqual(["action"]);
      // A past run open, not read yet, running, waiting, stopped or ended: the same place, once, never beside its status.
      for (const status of [undefined, "running", "waiting", "interrupted", "paused", "succeeded"] as const) {
        h.run = status === undefined ? undefined : runOf(status);
        const shown = screen(Screen, thread, entryId);
        expect(whyPlaces(shown), `${kind} screen, its run ${status ?? "not read yet"}`).toEqual(["action"]);
        expect(byTestId(propsOf(shown, RunBar)?.note as ReactNode, "not-runnable")).toBeUndefined();
        expect(runWhy(shown)).toBe(`${entryId}-tools.ts no longer loads`);
        // Only a run that still runs keeps an action there: its Cancel. A waiting one offers no Review either.
        expect(screenAction(shown), `${kind} screen, its run ${status ?? "not read yet"}`).toBe(status === "running" ? "Cancel" : undefined);
      }
      // While it runs, the reason comes first, then Cancel, then the ⋯.
      h.run = runOf("running");
      const side = drawnBar(propsOf(screen(Screen, thread, entryId), RunBar) as unknown as RunBarProps);
      expect(side.indexOf('data-testid="not-runnable"')).toBeLessThan(side.indexOf('data-testid="run-action"'));
      h.run = undefined;
    }
  });

  it("broken workflow: the Tests sheet names the file that does not load", () => {
    h.run = PAST_RUN;
    /** Why the Tests sheet runs nothing from here, as the screen would open it now (undefined: it runs them). */
    const testsWords = () => testsRunWords(h.workspace as WorkspaceActionsInput);
    goodWeekly();
    screen(EntryView, AT_TURN);
    expect(testsWords(), "while its file loads").toBeUndefined();
    // Its file stops loading: the file the cause card and the map's line name, never "needs Weekly summary to run here".
    brokenWeekly();
    screen(EntryView, AT_TURN);
    expect(testsWords()).toBe("Running them needs weekly-tools.ts to load.");
    // Opened again while the page's last read says the file does not load: the same words from the first frame.
    h.entry = undefined;
    screen(EntryView, AT_TURN);
    expect(testsWords()).toBe("Running them needs weekly-tools.ts to load.");
    // An entry the server cannot run keeps its own words; width has none.
    expect(testsRunWords({ readOnly: true, agent: "Weekly summary", loadProblem: undefined })).toBe("Running them needs Weekly summary to run here.");
    expect(testsRunWords({ readOnly: false, agent: "Weekly summary", loadProblem: undefined })).toBeUndefined();
  });

  it("broken workflow: a step's settings are not offered while its file does not load; its code can still be edited", () => {
    h.run = PAST_RUN;
    h.connection.info.capabilities = ["call-try", "presets", "source-edit"];
    // While its file loads, a link to the step's settings opens them in the turns' place.
    goodWeekly();
    expect(replacedType(screen(EntryView, { ...AT_STEP, tab: "settings" }))).toBe(NodeSettings);
    // Its file stops loading: omega dev refuses a settings save, so the same link opens the step instead (as the turn's ⋯
    // offers no Change settings… then); Edit code, which is how the file gets fixed, still opens.
    brokenWeekly();
    expect(replacedType(screen(EntryView, { ...AT_STEP, tab: "settings" }))).toBe(StepView);
    expect(replacedType(screen(EntryView, { ...AT_STEP, tab: "code" }))).toBe(CodeEditor);
    // The same while the screen reads the entry again, from the first frame.
    h.entry = undefined;
    expect(replacedType(screen(EntryView, { ...AT_STEP, tab: "settings" }))).toBe(StepView);
    // Saved and fixed: the settings open again.
    goodWeekly();
    expect(replacedType(screen(EntryView, { ...AT_STEP, tab: "settings" }))).toBe(NodeSettings);
  });

  it("healthy entry: an earlier interrupted turn offers Continue from the first frame while its read is pending", () => {
    // omega dev runs workflows here; the conversation's first turn stopped after its draft, its second ran through.
    h.connection.info.capabilities = ["call-try", "runs"];
    h.conversation = TWO_TURNS;
    const at: GraphRoute = { kind: "entry", entryId: "weekly", runId: "run_b", xray: 0 };
    // The entry screen read it a moment ago, while its file loads.
    goodWeekly();
    expect(turnsOfStory(screen(EntryView, at))[0]!.props.onContinue).toBeDefined();
    // Opened again: this screen's own read is still pending, and the page's last read says the entry runs here, so the
    // earlier turn's Continue is there from the first frame, never late (it would move what is under it).
    h.entry = undefined;
    const reading = turnsOfStory(screen(EntryView, at));
    expect(reading[0]!.props.onContinue, "the earlier turn's Continue while the read is pending").toBeDefined();
    expect(stoppedLine(reading[0]!)).toEqual({ said: true, action: "Continue" });
    // A page that never read the entry knows nothing of whether it runs: no Continue until the read lands.
    h.epoch += 1;
    expect(turnsOfStory(screen(EntryView, at))[0]!.props.onContinue).toBeUndefined();
    // Nor where omega dev runs nothing.
    h.connection.info.capabilities = ["call-try"];
    goodWeekly();
    expect(turnsOfStory(screen(EntryView, at))[0]!.props.onContinue).toBeUndefined();
  });
});

// A bridged agent (LangGraph through omega-bridge/1) that was cut off while it waited on its own question: omega dev
// refuses its Continue (Continue would send the turn's first message as the answer), so no Continue is drawn and Mod+Enter
// does not ask for one. A native turn interrupted the same way still continues (the cases above).
describe("a bridged turn interrupted while it waits for an answer offers no Continue", () => {
  const asked = { ...checkpoint(1, [], [], ["agent"], "waiting"), state: { bridge: { entryId: "weekly", state: "native" } } };
  const answered = { ...checkpoint(1, [], [], [], "finished"), state: { bridge: { entryId: "weekly", state: "native" } } };
  const bridged = (last: typeof asked, extra: Partial<StudioRunView>) =>
    runView("interrupted", INTERRUPTED_STEPS, [checkpoint(0, ["input"], ["input-agent"], ["agent"]), last], { entryId: "weekly", ...extra });
  const conversation = (...views: StudioRunView[]): Conversation => ({
    turns: turnsOf(views.map((view, index) => ({ id: view.id, createdMs: index + 1 }))),
    runs: new Map(views.map((view) => [view.id, record(view)])), ready: true, totals: false
  });
  /** The story column as drawn (its turns and its composer). */
  function drawnStory(shown: ReactElement): string {
    const column = propsOf(shown, StoryColumn) as unknown as StoryColumnProps;
    function Drawn(): ReactElement { return StoryColumn(column); }
    return renderToStaticMarkup(<Drawn />);
  }

  it("an earlier turn says where it stopped without a Continue; one interrupted after its answer keeps Continue", () => {
    h.connection.info.capabilities = ["call-try", "runs"];
    goodWeekly();
    const at: GraphRoute = { kind: "entry", entryId: "weekly", runId: "run_b", xray: 0 };
    h.conversation = conversation(bridged(asked, { id: "run_a" }), DONE_VIEW);
    expect(stoppedLine(turnsOfStory(screen(EntryView, at))[0]!)).toEqual({ said: true, action: undefined });
    h.conversation = conversation(bridged(answered, { id: "run_a" }), DONE_VIEW);
    expect(stoppedLine(turnsOfStory(screen(EntryView, at))[0]!)).toEqual({ said: true, action: "Continue" });
  });

  it("the last turn's composer says Continue cannot answer and offers Stop instead, and Mod+Enter continues nothing", () => {
    h.connection.info.capabilities = ["call-try", "runs"];
    goodWeekly();
    const view = bridged(asked, { id: "run_1" });
    h.conversation = conversation(view);
    h.run = runFromView(view);
    const markup = drawnStory(screen(EntryView, AT_TURN));
    expect(markup).toContain('data-phase="interrupted"');
    expect(markup).toContain('data-testid="interrupted-answer-pending"');
    expect(markup).toMatch(/data-testid="run-stop"[^>]*>Stop</);
    expect(markup).not.toMatch(/data-testid="run-action"[^>]*>Continue</);
    expect(markup).not.toContain("disabled");
    h.keys!.primary();
    expect(h.continued).toBe(0);
    // Interrupted after it was answered: Continue as before.
    const after = bridged(answered, { id: "run_1" });
    h.conversation = conversation(after);
    h.run = runFromView(after);
    const resumed = drawnStory(screen(EntryView, AT_TURN));
    expect(resumed).toContain('data-phase="interrupted"');
    expect(resumed).not.toContain('data-testid="interrupted-answer-pending"');
    expect(resumed).toMatch(/data-testid="run-action"[^>]*>Continue</);
    h.keys!.primary();
    expect(h.continued).toBe(1);
  });
});
