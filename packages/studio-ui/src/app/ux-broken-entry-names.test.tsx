// A broken entry keeps its last good names. While an entry's file does not load, omega dev names the entry by its id
// ("weekly") and cannot read its graph, so Studio used to call it "weekly" in the header's crumb, the turns, the screen's
// own title and Home, and its past steps "Agent" and "Approval". Every screen now names it by the label it last read
// while the file loaded (story/agent-name.ts), unless omega dev declares a label for the broken entry, which is current;
// a past step keeps its name and its calls but offers no Try this call (omega dev refuses a try then); and the map's
// place says calmly, padded as the map's other states are, what brings the map back, never the raw id.
//
// The header's crumb and Home run on the Node lifecycle host (presets/actions.test-helpers.ts), so their effects run;
// the chat, task tree and society screens are called under a server render, as chat/observed-follow.test.tsx does, and
// what they would draw is read from the elements they return.

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntry, StudioGraphDocument } from "@omega/studio-protocol/client";
import { ChatScreen } from "../chat/ChatScreen.js";
import { ChatView } from "../chat/ChatView.js";
import { MapProblem } from "../graph/map-problem.js";
import { checkpoint, gedge, gnode, graphDoc, ROUTER, runView, step } from "../graph/map-test-runs.js";
import { useHome, type HomeData } from "../home/useHome.js";
import { StepView } from "../inspector/StepView.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { RunBar } from "../run/RunBar.js";
import { runFromView } from "../run/run-model.js";
import { SocietyEntryView } from "../society/SocietyEntryView.js";
import { agentName, keptEntryGraph, keptEntryLabel, lookUpEntryLabel } from "../story/agent-name.js";
import { turnRows } from "../story/step-rows.js";
import { TreeEntryView } from "../tree/TreeEntryView.js";
import { EntryScreen } from "./EntryScreen.js";
import { MapReadProblem, type EntryViewProps } from "./EntryView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

// What omega dev answers now: the entry (`GET /entries/{id}`), Home's list, and the project's conversations.
const h = vi.hoisted(() => ({
  connection: { api: {}, info: { capabilities: ["call-try"] } },
  epoch: 0,
  entry: undefined as unknown,
  homeEntries: [] as unknown[],
  store: { project: { threads: {} as Record<string, unknown>, runs: {} }, decisions: [] as unknown[], ready: true, version: 0 },
  calls: [] as unknown[]
}));
vi.mock("./hooks.js", async (original) => ({
  ...(await original<typeof import("./hooks.js")>()),
  useMediaQuery: () => false,
  useLoad: (key: string) => {
    if (/^(chat-)?entry:/.test(key)) return h.entry === undefined ? { state: "loading" } : { state: "ready", value: h.entry };
    if (key.startsWith("home-entries:")) return { state: "ready", value: h.homeEntries };
    // Home's cards wait for one schema read for the agents it lists (its key names them): here it has read them all.
    if (key.startsWith("home-schemas:")) return { state: "ready", value: { ids: key.replace(/^home-schemas:[^:]*:/, ""), list: [], states: new Map() } };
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
  useProject: () => h.store
}));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => new Map(), forgetFirstInputs: () => undefined }));
vi.mock("../run/useRun.js", () => ({
  ACTION_SETTLE_MS: 3_000,
  useRun: () => ({
    model: undefined, gone: undefined, reconnecting: false, problem: undefined, busy: false,
    start: () => undefined, cancel: () => undefined, continueRun: () => undefined, runAgain: () => undefined, refresh: () => undefined
  })
}));
// The step's calls as omega dev lists them: the one model call the drafting step made. The list under "LLM calls" is the
// Calls tab's (calls/CallsTab.test.tsx); settings for a step and Add to a dataset read stores a server render cannot.
vi.mock("../calls/useNodeCalls.js", () => ({
  useNodeCalls: (runId: string, nodeId: string) => ({
    calls: { runId, nodeId, contentLane: "local", throughSeq: 2, calls: nodeId === "agent" ? h.calls : [], streaming: null }, live: null, problem: undefined
  })
}));
vi.mock("../calls/NodeCalls.js", () => ({ NodeCalls: () => null }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));
vi.mock("../datasets/AddToDataset.js", () => ({ AddToDataset: () => null }));

/** The client entry does not export the load-error type; read it off the entry. */
type StudioEntryLoadError = NonNullable<StudioEntry["loadError"]>;

const LOAD_ERROR: StudioEntryLoadError = {
  code: "invalid_entry", message: "omega.workflow.json is not valid JSON: Expected ':' after property name in JSON at position 272", hint: null
};
/** The entry as omega dev lists it while its file loads. */
const loaded = (id: string, kind: string, label: string): StudioEntry => ({
  id, kind, label, source: { module: "./omega.workflow.json", export: null }, status: "ready", loadError: null, runnable: true, default: false,
  fingerprint: "sha256:x"
});
/** The same entry once its file stops loading: named by its id (or by a label its manifest declares), with the load error. */
const broken = (id: string, kind: string, label = id): StudioEntry => ({
  ...loaded(id, kind, label), status: "error", loadError: LOAD_ERROR, runnable: false, fingerprint: null
});

const props = (entryId: string, onEntry?: (entryId: string, label: string) => void): EntryViewProps => ({
  route: { kind: "entry", entryId, runId: undefined, xray: 0 }, entryId, navigate: () => undefined, theme: "light",
  onThreadChange: () => undefined, ...(onEntry === undefined ? {} : { onEntry })
});

/** The labels the header's crumb is sent by the entry's screen (its effect runs, as on the page). */
function crumbs(entryId: string): string[] {
  const said: string[] = [];
  const onEntry = (_id: string, label: string) => { said.push(label); };
  function Witness(): null {
    EntryScreen(props(entryId, onEntry));
    return null;
  }
  new ActionHost(() => <Witness />).unmount();
  return said;
}

/** The props of the first element of `type` in what a screen returns (never drawn: only read). */
function propsOf(node: ReactNode, type: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = propsOf(child, type);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isValidElement<{ readonly children?: ReactNode }>(node)) return undefined;
  if (node.type === type) return node.props as Record<string, unknown>;
  return propsOf(node.props.children, type);
}

/** The title an entry screen gives the agent: a chat's heading (ChatView's), a task tree's or a society's run bar. */
function screenTitle(Screen: (entryProps: EntryViewProps) => ReactElement, entryId: string): unknown {
  let title: unknown;
  function Probe(): null {
    const shown = Screen(props(entryId));
    title = (shown.type === ChatView ? shown.props as Record<string, unknown> : propsOf(shown, RunBar))?.title;
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return title;
}

/** What Home shows, mounted afresh (Back from a workspace): its read answers at once. */
function home(): HomeData {
  let shown: HomeData | undefined;
  function Witness(): null {
    shown = useHome();
    return null;
  }
  new ActionHost(() => <Witness />).unmount();
  if (shown === undefined) throw new Error("Home did not render");
  return shown;
}

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&quot;/g, "\"").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

// The weekly summary as it ran while its file loaded: it drafted the summary, then a person approved it.
const WEEKLY = graphDoc(
  [gnode("input", "input"), gnode("agent", "agent", { label: "Draft the weekly summary" }), gnode("approval", "approval", { label: "Policy approval" }),
    gnode("final", "output")],
  [gedge("input", "agent"), gedge("agent", "approval"), gedge("approval", "final")]
);
const PAST_VIEW = runView("succeeded", [
  step("input", "input", 0, { message: "Summarize my week in three lines" }), step("agent", "agent", 1, { content: "Three lines" }),
  step("approval", "approval", 2, { approved: true }), step("final", "output", 3, "Three lines")
], [
  checkpoint(0, ["input"], ["input-agent"], ["agent"]),
  checkpoint(1, ["input", "agent"], ["input-agent", "agent-approval"], ["approval"]),
  checkpoint(2, ["input", "agent", "approval"], ["input-agent", "agent-approval", "approval-final"], ["final"]),
  checkpoint(3, ["input", "agent", "approval", "final"], ["input-agent", "agent-approval", "approval-final"], []),
  checkpoint(3, ["input", "agent", "approval", "final"], ["input-agent", "agent-approval", "approval-final"], [], "finished")
]);
const PAST_TURN = { view: PAST_VIEW, status: "succeeded" as const, totals: undefined, decisions: [], live: undefined };
const stepNames = (graph: StudioGraphDocument | undefined) => turnRows(PAST_TURN, graph).filter((row) => row.kind === "step").map((row) => row.title);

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
const PAST_RUN = runFromView(PAST_VIEW);
const stepView = (graph: StudioGraphDocument | undefined, canTry: boolean | "default") => renderToStaticMarkup(canTry === "default"
  ? <StepView run={PAST_RUN} graph={graph} nodeId="agent" stepIndex={undefined} entryId="weekly" readOnly={false} where={undefined}
    close={() => undefined} openFork={() => undefined} />
  : <StepView run={PAST_RUN} graph={graph} nodeId="agent" stepIndex={undefined} entryId="weekly" readOnly={false} where={undefined}
    close={() => undefined} openFork={() => undefined} canTry={canTry} />);

beforeEach(() => {
  // Each case is its own accepted key: nothing one kept is seen by another (story/agent-name.ts keys by it).
  h.epoch += 1;
  h.entry = undefined;
  h.homeEntries = [];
  h.store = { project: { threads: {}, runs: {} }, decisions: [], ready: true, version: 0 };
});

describe("a broken entry keeps its last good names", () => {
  it("a broken entry keeps its last good label in the breadcrumb, turns, every entry screen's title and Home", () => {
    // Still being read: nothing to name it by yet (the header waits, as before).
    expect(keptEntryLabel(h.connection, h.epoch, "weekly", undefined)).toBeUndefined();
    expect(crumbs("weekly")).toEqual([]);

    // Read while its file loads: its own label, in the crumb and the turns.
    h.entry = loaded("weekly", "workflow", "Weekly summary");
    expect(crumbs("weekly")).toEqual(["Weekly summary"]);
    // The file stops loading: omega dev names it "weekly"; the crumb, sent afresh by a screen opened again (from Home, or
    // a new conversation's first turn), keeps "Weekly summary", and so do the turns ("Weekly summary worked on it").
    h.entry = broken("weekly", "workflow");
    expect(crumbs("weekly")).toEqual(["Weekly summary"]);
    const label = keptEntryLabel(h.connection, h.epoch, "weekly", broken("weekly", "workflow"));
    expect(label).toBe("Weekly summary");
    expect(agentName("weekly", label)).toBe("Weekly summary");

    // Each screen's own title (a chat's heading, a task tree's and a society's run bar) says it the same way.
    for (const [Screen, entryId, kind, named] of [
      [ChatScreen, "helper", "agent", "Support helper"], [TreeEntryView, "plan", "tree", "Trip planner"], [SocietyEntryView, "council", "society", "Review council"]
    ] as const) {
      h.entry = loaded(entryId, kind, named);
      expect(screenTitle(Screen, entryId)).toBe(named);
      h.entry = broken(entryId, kind);
      expect(screenTitle(Screen, entryId), `${kind} screen while its file does not load`).toBe(named);
    }

    // Home: Needs attention and Recent conversations name it by the same label once its file stops loading.
    h.store.project.threads = {
      thread_weekly: {
        id: "thread_weekly", entryId: "weekly", name: "Monday's summary", runs: [], runCount: 1, updatedAt: "2026-11-09T10:00:00.000Z",
        status: "idle", lastRunStatus: "succeeded", lastRunId: null
      }
    };
    h.homeEntries = [loaded("weekly", "workflow", "Weekly digest")];
    const good = home();
    expect(good.lists.agents.map((agent) => agent.label)).toEqual(["Weekly digest"]);
    expect(good.recent.map((row) => row.agent)).toEqual(["Weekly digest"]);
    h.homeEntries = [broken("weekly", "workflow")];
    const after = home();
    expect(after.entries.state === "ready" && after.entries.value.map((entry) => entry.label)).toEqual(["Weekly digest"]);
    expect(after.lists.attention.map((item) => item.label)).toEqual(["Weekly digest"]);
    expect(after.recent.map((row) => row.agent)).toEqual(["Weekly digest"]);
    // And the workspace opened from there says it too: Home's read was the newest good one.
    h.entry = broken("weekly", "workflow");
    expect(crumbs("weekly")).toEqual(["Weekly digest"]);

    // An entry that has never loaded on this page has no good name to keep: it is named as omega dev names it.
    expect(keptEntryLabel(h.connection, h.epoch, "never-loaded", broken("never-loaded", "workflow"))).toBe("never-loaded");
  });

  it("a label declared by omega dev for a broken entry wins over the kept one", () => {
    expect(keptEntryLabel(h.connection, h.epoch, "support", loaded("support", "workflow", "Support"))).toBe("Support");
    // Its manifest (omega.studio.json) renames it while its module is broken: omega dev keeps that declared label for the
    // failed entry, so it is current, on every screen and in Home's snapshot alike.
    expect(keptEntryLabel(h.connection, h.epoch, "support", broken("support", "workflow", "Support desk"))).toBe("Support desk");
    expect(lookUpEntryLabel(h.connection, h.epoch, "support", broken("support", "workflow", "Support desk"))).toBe("Support desk");
    h.entry = broken("support", "tree", "Support desk");
    expect(screenTitle(TreeEntryView, "support")).toBe("Support desk");
    expect(crumbs("support")).toEqual(["Support desk"]);
    // A broken read keeps nothing: named by its id again, it is called by the last label read while it loaded.
    expect(keptEntryLabel(h.connection, h.epoch, "support", broken("support", "workflow"))).toBe("Support");
  });

  it("a name kept under one key is never carried to another", () => {
    keptEntryLabel(h.connection, h.epoch, "workflow", loaded("workflow", "workflow", "Weekly summary"));
    keptEntryGraph(h.connection, h.epoch, "workflow", WEEKLY);
    expect(keptEntryLabel(h.connection, h.epoch, "workflow", broken("workflow", "workflow"))).toBe("Weekly summary");
    // A restart with a new key may serve another project, whose omega.workflow.json has the same id ("workflow").
    expect(keptEntryLabel(h.connection, h.epoch + 1, "workflow", broken("workflow", "workflow"))).toBe("workflow");
    expect(keptEntryGraph(h.connection, h.epoch + 1, "workflow", undefined)).toBeUndefined();
    // Another page's connection never shares it either.
    expect(keptEntryLabel({}, h.epoch + 1, "workflow", broken("workflow", "workflow"))).toBe("workflow");
  });

  it("past steps keep their names and Try this call is not offered while the file does not load", () => {
    // Without a graph a turn's steps fall back to their ids in words: what the walk saw once the file broke.
    expect(stepNames(undefined)).toEqual(["Agent", "Approval"]);
    // Read while the file loads: the graph's own names.
    expect(keptEntryGraph(h.connection, h.epoch, "weekly", WEEKLY)).toBe(WEEKLY);
    expect(stepNames(WEEKLY)).toEqual(["Draft the weekly summary", "Policy approval"]);
    // The file stops loading and the graph cannot be read: the turn's steps keep the names they had.
    const kept = keptEntryGraph(h.connection, h.epoch, "weekly", undefined);
    expect(kept).toBe(WEEKLY);
    expect(stepNames(kept)).toEqual(["Draft the weekly summary", "Policy approval"]);
    // Another entry's graph is never borrowed.
    expect(keptEntryGraph(h.connection, h.epoch, "other-entry", undefined)).toBeUndefined();

    // The step view of the drafting step, while its file loads: its name, its calls, and Try this call.
    const loading = stepView(kept, "default");
    expect(loading).toContain("<span>Draft the weekly summary</span>");
    expect(loading).toContain('data-testid="step-view-calls"');
    expect(loading).toContain('data-testid="step-view-try-call"');
    // While the file does not load (the workspace passes canTry={false}): the same name and calls, and no Try this call,
    // which omega dev would refuse ("The agent this turn ran cannot run here now").
    const notLoading = stepView(kept, false);
    expect(notLoading).toContain("<span>Draft the weekly summary</span>");
    expect(notLoading).toContain('data-testid="step-view-calls"');
    expect(notLoading).not.toContain('data-testid="step-view-try-call"');
    expect(text(notLoading)).not.toContain("Try this call");

    // A graph read again (the file fixed, a step renamed) names them from then on.
    const renamed = graphDoc(WEEKLY.nodes.map((node) => (node.id === "agent" ? { ...node, label: "Draft the summary" } : node)), [...WEEKLY.edges]);
    expect(stepNames(keptEntryGraph(h.connection, h.epoch, "weekly", renamed))).toEqual(["Draft the summary", "Policy approval"]);
    expect(stepNames(keptEntryGraph(h.connection, h.epoch, "weekly", undefined))).toEqual(["Draft the summary", "Policy approval"]);
  });

  it("the map problem text is padded and does not repeat the raw id", () => {
    // What omega dev answers for the graph of an entry whose file does not load.
    const message = `Entry "weekly" failed to load: ${LOAD_ERROR.message}`;
    const calm = renderToStaticMarkup(<MapReadProblem message={message} module="./omega.workflow.json" />);
    // While the file does not load: what brings the map back, in the cause card's words; never the id or the error again
    // (the card in the composer's place says it), and no alarm.
    expect(text(calm)).toBe("The map comes back as soon as omega.workflow.json loads.");
    expect(calm).not.toContain("weekly");
    expect(calm).not.toContain('role="alert"');
    expect(calm).toMatch(/^<div class="canvas map-problem" data-testid="map-read-problem" data-cause="code"><p class="code-not-loading-note quiet">/);
    // Any other read that fails says why, without the server's `Entry "<id>"` prefix.
    const failed = renderToStaticMarkup(<MapReadProblem message={message} module={undefined} />);
    expect(text(failed)).toBe(`The map could not be read: ${LOAD_ERROR.message}`);
    expect(failed).not.toContain("weekly");
    expect(failed).toMatch(/^<div class="canvas map-problem" data-testid="map-read-problem"><p class="problem" role="alert">/);
    expect(text(renderToStaticMarkup(<MapReadProblem message="HTTP 500" module={undefined} />))).toBe("The map could not be read: HTTP 500");
    // Never the could-not-draw state's own test id (its specs count that state).
    expect(calm + failed).not.toContain('data-testid="map-problem"');
    // The same frame as the map's other state in its place, "The map couldn't be drawn" (graph/map-problem.tsx).
    const drawn = renderToStaticMarkup(<MapProblem graph={ROUTER} statuses={undefined} reason="its layout stopped with an error (x)" onSelectNode={() => undefined} />);
    expect(drawn).toMatch(/^<div class="canvas map-problem"/);
    // That frame is padded (24 px all round); each sentence sits in it with no margin of its own: the problem at a reading
    // width, the calm line as the cause card's own "Send comes back as soon as it loads".
    const map = readFileSync(new URL("../graph/map.css", import.meta.url), "utf8");
    expect(map).toMatch(/\.map-problem \{[^}]*\bpadding: 24px;/);
    expect(map).toMatch(/\.map-problem \.problem \{[^}]*\bmargin: 0;[^}]*\bmax-width: 60ch;/);
    const failure = readFileSync(new URL("../failure/failure.css", import.meta.url), "utf8");
    expect(failure).toMatch(/\.code-not-loading-note \{[^}]*\bmargin: 0;/);
  });
});
