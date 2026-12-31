// An entry's screen, chat-aware (UX spec §4.13): an agent entry opens in Chat; `Chat | Graph` (and `g`)
// switches to its graph, the ordinary entry view of the graph a chat turn runs on (input, the agent, output)
// with the agent's tools named beside it. Every other entry kind gets the entry view unchanged. While the agent's file
// does not load, the chat still names it by its last good label (story/agent-name.ts keptEntryLabel), as the header does,
// and its composer's place is the cause card that names the file (chat/ChatView.tsx `load`).

import { useCallback, useEffect, useState, type ReactElement } from "react";
import { OmegaAgentObserved } from "@omega/studio-adapter-omega-agents/browser";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useProject } from "../changes/ProjectProvider.js";
import { LazyDecisionPanel as DecisionPanel } from "../interrupts/lazy-decision-panel.js";
import { EntryView, type EntryViewProps } from "../app/EntryView.js";
import { HeaderSlotContext } from "../app/header-slot.js";
import { ownsModalFocus } from "../app/modal-stack.js";
import { useLoad } from "../app/hooks.js";
import { useDevState } from "../drift/DevEvents.js";
import { entryLoadProblem } from "../failure/load-problem.js";
import type { GraphRoute, StudioPageRoute } from "../router/routes.js";
import type { Navigate } from "../router/useRoute.js";
import { CallsUnseenScope } from "../story/calls-unseen.js";
import { keptEntryLabel } from "../story/agent-name.js";
import { runDefaults } from "../story/run-defaults.js";
import { useStepCalls } from "../story/useStepCalls.js";
import { ChatView } from "./ChatView.js";
import { GraphRunLabel } from "./GraphRunLabel.js";
import { ModeToggle } from "./ModeToggle.js";
import "./chat.css";

export function ChatScreen(props: EntryViewProps): ReactElement {
  const { route, entryId, navigate } = props;
  const { generation } = useDevState();
  const entry = useLoad(`chat-entry:${entryId}:${generation}`, (api) => api.entry(entryId));
  const { connection, epoch } = useConnection();
  const { project } = useProject();
  const [decisionRevision, setDecisionRevision] = useState(0);
  // The run the Graph view shows, named in its bar ("Turn 2 of 2 (latest)").
  const [where, setWhere] = useState<string | undefined>();
  // Below 1280 px the Graph view's conversations button and Story / Map sit in its bar, not the page's header, so the
  // header is the one Chat has and Chat | Graph keeps one place on screen in both.
  const [controls, setControls] = useState<HTMLElement | null>(null);
  // A durable wait (or a pause or interruption) ends the run stream, so leaving one, or a new attempt while settled in one,
  // re-follows the run (KI AG-2). Queued, running and finished runs keep the open stream: re-mounting there would only jump
  // the scroll and could drop a run's only subscriber, which an onDisconnect: "cancel" run would treat as a disconnect.
  const observedRun = route.runId === undefined ? undefined : project.runs[route.runId];
  const observedKey = `${route.runId ?? ""}:${observedFollow(observedRun)}:${decisionRevision}`;
  const omegaAgent = entry.state === "ready" && entry.value.kind === "omega-agent";
  const agent = entry.state === "ready" && (entry.value.kind === "agent" || omegaAgent);
  // Its heading, the model check and "Say something to …" call it by this: never its id once a good read named it.
  const title = keptEntryLabel(connection, epoch, entryId, entry.state === "ready" ? entry.value : undefined);
  const graph = route.view === "graph";
  const toggle = useCallback(() => navigate(modeRoute(route, !graph)), [navigate, route, graph]);
  // In Graph a pick (a conversation or a turn in the list) stays in Graph unless it names its view, and Graph comes back
  // on Story or Map as left. A route with no view in its hash (Home, the Runs page) drops the field (routes.ts routeHash).
  const stay = useCallback<Navigate>((next, options) => navigate({ view: "graph", ...next } as StudioPageRoute, options), [navigate]);
  const map = useState(false);
  useEffect(() => {
    if (!agent) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.key !== "g") return;
      if ((event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true]") != null) return;
      // A sheet open over the chat keeps its keys, wherever focus is (app/modal-stack.ts, as the Timing shortcut asks).
      if (!ownsModalFocus(document.body)) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [agent, toggle]);
  if (entry.state === "loading") return <main className="home" aria-busy="true"><p className="muted">Loading…</p></main>;
  if (!agent) return <EntryView {...props} />;
  // While its file does not load, the composer's place names the file and the error (the cause card), never createOmega.
  const load = entryLoadProblem(entry.value);
  if (!graph) {
    const name = title ?? entry.value.label;
    // An Omega agent's harness makes its model calls itself: Studio is told of its steps, not of these calls.
    return <CallsUnseenScope value={omegaAgent}>
      <ChatView {...props} title={name} runnable={entry.value.runnable} onGraph={toggle} appendOnly={omegaAgent} load={load} />
    </CallsUnseenScope>;
  }
  if (omegaAgent) return <OmegaAgentObserved key={observedKey} client={connection.api} runId={route.runId} onChat={toggle}
    decision={<DecisionPanel inline selection={{ kind: "decision" }} entryId={entryId} graph={undefined} runId={route.runId}
      run={undefined} stepIndex={undefined} tab={undefined} selectTab={() => undefined} readOnly={false}
      onRun={() => undefined} runNote={undefined} close={toggle} onRunChanged={() => setDecisionRevision((revision) => revision + 1)} />} />;
  return (
    <div className="agent-graph" data-testid="agent-graph">
      {/* Its bar sits beside the conversations rail, as Chat's does, so switching views never moves the rail. */}
      <HeaderSlotContext.Provider value={controls}><EntryView {...props} navigate={stay} map={map} onWhere={setWhere} railOpenWhenWide bar={
        <div className="agent-graph-bar">
          <span className="agent-graph-controls" ref={setControls} />
          <GraphRunLabel where={where} />
          <AgentTools entryId={entryId} generation={generation} runId={route.runId} />
          <ModeToggle mode="graph" onToggle={toggle} />
        </div>
      } /></HeaderSlotContext.Provider>
    </div>
  );
}

/** The same place in the other mode: the graph keeps the reply selected as its run; chat keeps the run as its leaf. */
export function modeRoute(route: GraphRoute, graph: boolean): GraphRoute {
  return graph
    ? { ...route, step: undefined, nodeId: undefined, tab: undefined, subagent: undefined, view: "graph" }
    : { ...route, step: undefined, nodeId: undefined, tab: undefined, subagent: undefined, view: undefined };
}

/**
 * The tools the agent may call, named beside its graph (they run inside the agent's step, not as nodes), with the server
 * tools the selected run's model calls carried (the provider runs those itself).
 */
function AgentTools({ entryId, generation, runId }: { readonly entryId: string; readonly generation: number; readonly runId: string | undefined }): ReactElement | null {
  const schemas = useLoad(`chat-tools:${entryId}:${generation}`, (api) => api.entrySchemas(entryId));
  const run = useLoad(`chat-tools-run:${runId ?? ""}`, (api) => runId === undefined ? Promise.resolve(undefined) : api.getRun(runId));
  const agentSteps = run.state === "ready" && run.value !== undefined ? run.value.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId) : [];
  const serverTools = runDefaults(useStepCalls(runId ?? "", agentSteps, runId !== undefined && agentSteps.length > 0, run.state))?.applied.serverTools ?? [];
  if (schemas.state !== "ready" || (schemas.value.tools.length === 0 && serverTools.length === 0)) return null;
  return <AgentToolsLine tools={schemas.value.tools} serverTools={serverTools} />;
}

/** "Tools get_weather web_search server": the agent's own tools, then the provider's server tools, each marked server. */
export function AgentToolsLine({ tools, serverTools }: {
  readonly tools: readonly { readonly name: string; readonly description?: string | undefined }[]; readonly serverTools: readonly string[];
}): ReactElement {
  return (
    <p className="agent-tools" data-testid="agent-tools">
      <span className="quiet">Tools</span>
      {tools.map((item) => <code key={item.name} title={item.description} data-testid="agent-tool">{item.name}</code>)}
      {serverTools.map((name) => (
        <code key={`server:${name}`} title="A server tool: the provider runs it" data-testid="agent-server-tool">{name}<span className="quiet"> server</span></code>
      ))}
    </p>
  );
}

/** The part of a run's change-stream record that decides whether Observed execution must open its run stream again. */
export function observedFollow(run: { readonly status: string; readonly attempt: number } | undefined): string {
  return run !== undefined && (run.status === "waiting" || run.status === "paused" || run.status === "interrupted") ? `${run.status}@${run.attempt}` : "live";
}
