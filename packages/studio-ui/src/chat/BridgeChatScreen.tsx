// A bridge entry's screen (LangGraph Studio's chat mode, read-only): the entry's graph, as every other entry kind has
// it, and, when the shown run's state holds LangChain messages (a MessagesState graph), `Chat | Graph` (and `g`) to read
// them as a conversation. The run is the route's, or the thread's newest; its messages come from the run read the page
// already makes (chat/langchain-messages.ts bridgeRunMessages). When the entry takes a send (chat/bridge-send.ts takesSend,
// the server's own signal) Chat ends in the Composer: a message is one run on the thread, and the route moves to it;
// while the thread's run answers, Send is Stop. A message that has a checkpoint to replay from offers one quiet "Rerun from here" (chat/RerunFromHere.tsx),
// except while the thread's run answers or waits at a pause. Where the entry view carries the state-edit flag, a person's
// message that is the last message of a held root checkpoint offers "Edit" (chat/EditMessage.tsx, chat/bridge-edit.ts): the edited text
// is written into the thread's state there (the thread-state route), under the same conditions as a rerun. A run that
// works, waits or failed has no messages of its own: Chat stays, with those of the turn before, then what was asked and how
// the run stands (`turnBefore`). A run without messages in a thread that has none, a stateless entry with no run, or a run
// still loading shows the graph alone, as before; a link to Chat for such a run opens the graph.
// Chat's place in the URL is `view=transcript` (`view=chat` is already an agent's default, its absence).
// Generative UI: each UI message of the run's state `ui` key (and, while the run answers, of its `ui` stream) is drawn in a
// sandboxed frame (gen-ui/GenUiFrame.tsx) beneath the chat message its metadata.message_id names; one naming no message
// follows the conversation. The entry's bundle list is read once per entry.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { keysReach } from "../app/modal-stack.js";
import type { StudioChatImage, StudioEntry, StudioModeFrame, StudioProjectState, StudioRunView } from "@omega/studio-protocol/client";
import { EntryView, type EntryViewProps } from "../app/EntryView.js";
import { useLoad } from "../app/hooks.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { GraphRoute } from "../router/routes.js";
import { answeringRunOf, PAUSED_COPY, pausedRunOf, pausedRunOfRefusal, pauseRoute, sendRefusal, takesSend } from "./bridge-send.js";
import { messageIndexOf, replayCheckpoints } from "./bridge-rerun.js";
import { editPoints as editPointsOf, takesStateEdit, type EditPoint } from "./bridge-edit.js";
import { EditMessage } from "./EditMessage.js";
import { Composer } from "./Composer.js";
import { askedMessages, bridgeRunMessages, langChainTranscript, messageIdOf, runError, type LangChainChatItem } from "./langchain-messages.js";
import { bridgeRunUi, ChatUiMessages, UiFrameStream } from "../gen-ui/ChatUi.js";
import { entryUiOf, loadEntryUi } from "../gen-ui/load.js";
import type { StudioEntryUi } from "../gen-ui/protocol.js";
import { uiMessagesByChatMessage, type GroupedUiMessages } from "../gen-ui/ui-by-message.js";
import { ModeToggle } from "./ModeToggle.js";
import { cancelWithUndo, runUndoable, takesStopAndUndo, undoTurn } from "../run/stop-undo.js";
import { deploymentStopView, subscribeDeploymentStop } from "../deployment/stop-state.js";
import { RerunFromHere } from "./RerunFromHere.js";
import { StreamedWords } from "./StreamedWords.js";
import { ToolCallRow } from "./ToolCallRow.js";
import { Markdown } from "../render/Markdown.js";
import "./chat.css";

export function BridgeChatScreen(props: EntryViewProps): ReactElement {
  const { route, navigate } = props;
  const { project } = useProject();
  const threadId = route.kind === "thread" ? route.threadId : undefined;
  const runId = route.runId ?? (threadId === undefined ? undefined : project.threads[threadId]?.lastRunId ?? undefined);
  const stored = runId === undefined ? undefined : project.runs[runId];
  // Read again whenever the change stream says the run moved on (it ended, or a Continue started another attempt).
  const run = useLoad<StudioRunView | undefined>(`bridge-chat-run:${runId ?? ""}:${stored?.status ?? ""}:${stored?.attempt ?? ""}`,
    (api) => runId === undefined ? Promise.resolve(undefined) : api.getRun(runId));
  const loaded = run.state === "ready" ? run.value : undefined;
  const current = runId !== undefined && loaded?.id === runId ? loaded : undefined;
  // While another run of the thread (its newer turn, say) is being read, Chat keeps the run it showed, and says so,
  // rather than giving way to the graph until the read lands.
  const earlier = current === undefined && runId !== undefined && run.state === "ready" && route.view === "transcript"
    && loaded !== undefined && loaded.threadId !== null && loaded.threadId === threadId ? loaded : undefined;
  const entry = useLoad(`bridge-chat-entry:${props.entryId}`, (api) => api.entry(props.entryId));
  const schemas = useLoad(`bridge-chat-schemas:${props.entryId}`, (api) => api.entrySchemas(props.entryId));
  // A read of the entry shown before (the same screen serves the next entry while its reads land) is not this entry's.
  const thisEntry = entry.state === "ready" && entry.value.id === props.entryId ? entry.value : undefined;
  const thisSchemas = schemas.state === "ready" && schemas.value.entryId === props.entryId ? schemas.value : undefined;
  const sendable = threadId !== undefined && takesSend(thisEntry, thisSchemas);
  // The newest run of a thread has no messages while it works or waits, and none after it failed: the turn before it is kept
  // on screen, from this page's own reads or, on a page just opened, read once.
  const kept = useRef<StudioRunView | undefined>();
  const newest = current ?? earlier;
  const own = useMemo(() => langChainTranscript(bridgeRunMessages(newest)), [newest]);
  if (newest !== undefined && own.length > 0) kept.current = newest;
  const known = kept.current?.threadId === threadId && kept.current?.entryId === props.entryId ? kept.current : undefined;
  // While a run works, its read does not hold what it was asked: a message sent from here is known.
  const [sent, setSent] = useState<{ readonly runId: string; readonly item: LangChainChatItem } | undefined>();
  // The newest run is known by its name and not read yet: a message was just sent, or the one shown before had none of its own (it failed, or
  // was stopped). The chat goes on over that moment too, with the turn before, and the message box keeps the cursor.
  const underway = threadId !== undefined && runId !== undefined && current === undefined && run.state !== "failed"
    && (sent?.runId === runId || (route.view === "transcript" && own.length === 0 && known !== undefined));
  const silent = underway || (threadId !== undefined && current !== undefined && own.length === 0 && current.status !== "succeeded");
  // The turn right before this run, unless it is the one kept: a reader can have looked at an older one last.
  const beforeId = silent && threadId !== undefined && current !== undefined ? runBefore(project, threadId, current) : undefined;
  const toRead = beforeId === known?.id ? undefined : beforeId;
  const read = useLoad<StudioRunView | undefined>(`bridge-chat-before:${toRead ?? ""}`, (api) => toRead === undefined ? Promise.resolve(undefined) : api.getRun(toRead));
  const before = toRead !== undefined && read.state === "ready" && read.value?.id === toRead ? read.value : known;
  if (before !== undefined) kept.current = before;
  const asked = useMemo(() => {
    const read = silent && current !== undefined ? langChainTranscript(askedMessages(current)) : [];
    return read.length === 0 && silent && sent !== undefined && sent.runId === runId ? [sent.item] : read;
  }, [silent, current, sent, runId]);
  const turnBefore = silent && (before !== undefined || (route.view === "transcript" && asked.length > 0));
  const view = turnBefore ? before : newest;
  const items = useMemo(() => turnBefore ? [...langChainTranscript(bridgeRunMessages(before)), ...asked.map((item) => ({ ...item, key: `asked-${item.key}` }))] : own,
    [turnBefore, before, asked, own]);
  const entryUi = useLoad(`bridge-chat-ui:${props.entryId}`, (api) => loadEntryUi(api, props.entryId));
  const thisUi = entryUi.state === "ready" ? entryUiOf(entryUi.value) : entryUi.state === "failed" ? NO_ENTRY_UI : undefined;
  // While the route's run answers (and the entry has a bundle to draw them with), its UI frames stream in; they apply on top of the state's `ui` of that run alone.
  const streaming = runId !== undefined && (stored?.status === "running" || stored?.status === "queued") && thisUi !== undefined && thisUi.bundles.length > 0;
  const [streamed, setStreamed] = useState<{ readonly runId: string | undefined; readonly frames: readonly StudioModeFrame[] }>({ runId: undefined, frames: [] });
  const onUiFrame = useCallback((from: string, frame: StudioModeFrame) => setStreamed((was) => {
    if (was.runId !== from) return { runId: from, frames: [frame] };
    return was.frames.some((seen) => seen.seq === frame.seq) ? was : { runId: from, frames: [...was.frames, frame] };
  }), []);
  const frames = view !== undefined && streamed.runId === view.id ? streamed.frames : NO_FRAMES;
  const ui = useMemo(() => uiMessagesByChatMessage({ ui: bridgeRunUi(view), frames }), [view, frames]);
  // "Rerun from here": a message's checkpoint to replay from, only where this entry's run holds one (chat/bridge-rerun.ts),
  // and only on the route's own run (never the earlier run kept on screen while the newer one is read).
  const points = useMemo(() => replayCheckpoints(current, props.entryId), [current, props.entryId]);
  // What the screen shows now: a rerun that settles after the person moved on does not move the route back.
  const shown = useRef({ entryId: props.entryId, threadId, runId }); shown.current = { entryId: props.entryId, threadId, runId };
  const [rerunning, setRerunning] = useState(false);
  // While the thread's run answers, Send is Stop and a replay would be refused as busy: no action is offered.
  const answering = threadId !== undefined && answeringRunOf(project, threadId) !== undefined;
  // While the thread's newest run waits at a pause, a replay would move the graph's thread on from it, and the pause's answer
  // would then be read against the replay's head, not the pause (as with a send, which the server refuses): no action is offered.
  const paused = threadId !== undefined && pausedRunOf(project, threadId) !== undefined;
  const rerun = useMemo(() => current === undefined || threadId === undefined || points.size === 0 || answering || paused ? undefined : {
    runId: current.id, points, busy: rerunning, setBusy: setRerunning, total: bridgeRunMessages(current)?.length ?? 0,
    started: (started: { readonly id: string }) => {
      const now = shown.current;
      if (now.entryId === props.entryId && now.threadId === threadId && now.runId === current.id) {
        navigate({ kind: "thread", threadId, runId: started.id, xray: 0, view: "transcript" });
      }
    }
  }, [current, threadId, points, navigate, answering, paused, rerunning, props.entryId]);
  // "Edit": only where the entry view carries the state-edit flag, on the route's own run, as a rerun is offered. An edit
  // already starting stays on screen when its own new run shows the thread answering, so it can still open that run.
  const editPoints = useMemo(() => takesStateEdit(thisEntry) ? editPointsOf(current, props.entryId) : new Map<number, EditPoint>(),
    [thisEntry, current, props.entryId]);
  const edit = useMemo(() => current === undefined || threadId === undefined || editPoints.size === 0 || ((answering || paused) && !rerunning) ? undefined : {
    runId: current.id, threadId, points: editPoints, busy: rerunning, setBusy: setRerunning, total: bridgeRunMessages(current)?.length ?? 0,
    started: (started: { readonly id: string; readonly threadId?: string | null }) => {
      const now = shown.current;
      if (now.entryId === props.entryId && now.threadId === threadId && now.runId === current.id) {
        navigate({ kind: "thread", threadId: typeof started.threadId === "string" && started.threadId !== "" ? started.threadId : threadId, runId: started.id, xray: 0, view: "transcript" });
      }
    }
  }, [current, threadId, editPoints, navigate, answering, paused, rerunning, props.entryId]);
  const offered = items.length > 0;
  const chat = offered && route.view === "transcript";
  // The graph starts and selects runs with the route it is given: it never carries the transcript mode on to them.
  const graphRoute = useMemo(() => route.view === "transcript" ? { ...route, view: undefined } : route, [route]);
  const toggle = useCallback(() => navigate(chatRoute(route, !chat)), [navigate, route, chat]);
  useEffect(() => {
    if (!offered) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.key !== "g" || !keysReach()) return;
      if ((event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true]") != null) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [offered, toggle]);
  if (chat) {
    return (
      <main className="bridge-chat" data-testid="bridge-chat" data-run-id={runId}>
        <div className="chat-main">
          <div className="run-bar chat-bar" data-testid="chat-bar">
            <div className="run-bar-main">
              <h1 className="run-title">Chat</h1>
              {earlier === undefined || turnBefore
                ? <span className="quiet">{turnBefore ? "The messages of this chat" : "The messages in this run's state"}{sendable || threadId === undefined || thisEntry === undefined || thisSchemas === undefined ? "" : ". To write one, use the input in Graph."}</span>
                : <span className="quiet" role="status" data-testid="bridge-chat-newer">The run shown before, until this one is read</span>}
            </div>
            <div className="run-bar-side"><ModeToggle mode="chat" onToggle={toggle} /></div>
          </div>
          {streaming && <UiFrameStream key={runId} runId={runId} onFrame={onUiFrame} />}
          <LangChainTranscript key={threadId ?? runId} items={items} turn={turnBefore ? { runId: runId!, status: stored?.status ?? current?.status ?? "queued", error: current === undefined ? undefined : runError(current), open: () => navigate(chatRoute(route, false)) } : undefined} rerun={rerun} edit={edit} ui={{ entryId: props.entryId, entryUi: thisUi, messages: ui }} />
          {sendable && <BridgeComposer key={`${props.entryId}:${threadId}`} threadId={threadId} title={thisEntry?.label ?? props.entryId} entry={thisEntry} navigate={navigate} route={route} onSent={setSent} />}
        </div>
      </main>
    );
  }
  // One frame whether or not Chat is offered, so the graph is never mounted again when the run's read lands.
  return (
    <div className="agent-graph" data-testid="bridge-graph">
      <EntryView {...props} route={graphRoute} />
      {offered && <div className="agent-graph-bar"><ModeToggle mode="graph" onToggle={toggle} /></div>}
    </div>
  );
}

const NO_ENTRY_UI: StudioEntryUi = { bundles: [], errors: [] };
const NO_FRAMES: readonly StudioModeFrame[] = [];

/** The same run in the other mode: Chat keeps only the run; the graph comes back without a selection, as it opens. */
export function chatRoute(route: GraphRoute, chat: boolean): GraphRoute {
  return { ...route, step: undefined, nodeId: undefined, tab: undefined, view: chat ? "transcript" : undefined };
}

/** The run of the thread that had answered last when `run` was made: it holds the messages up to it. */
export function runBefore(project: StudioProjectState, threadId: string, run: Pick<StudioRunView, "id" | "createdAt">): string | undefined {
  let before: StudioProjectState["runs"][string] | undefined;
  for (const each of Object.values(project.runs)) {
    if (each.threadId !== threadId || each.id === run.id || each.status !== "succeeded" || each.updatedAt > run.createdAt) continue;
    if (before === undefined || each.updatedAt > before.updatedAt) before = each;
  }
  return before?.id;
}

/** How a run without messages of its own stands, under what it was asked. */
interface TurnState { readonly runId: string; readonly status: string; readonly error: string | undefined; readonly open: () => void }
/** What a person does in Graph with a run that ended or stopped without an answer. */
const IN_GRAPH: Readonly<Record<string, string | undefined>> = { failed: "Look at it in Graph", interrupted: "Look at it in Graph", waiting: "Answer in Graph", paused: "Answer in Graph" };
function TurnLine({ runId, status, error, open }: TurnState): ReactElement {
  const words = status === "failed" ? `This message got no answer${error === undefined ? "." : `: ${error}`}`
    : status === "waiting" || status === "paused" ? "The agent waits for your answer." : status === "cancelled" ? "Stopped before it answered."
      : status === "interrupted" ? "This message was interrupted before it was answered." : undefined;
  // A run that has answered stands here until its messages are read: what was written stays until the finished message takes its place.
  if (words === undefined) {
    return (
      <li className="chat-message chat-agent" data-testid="bridge-chat-turn" data-status={status}>
        <StreamedWords runId={runId} waiting={<p className="quiet" role="status">Working on it…</p>} />
      </li>
    );
  }
  return (
    <li className="chat-message chat-agent" data-testid="bridge-chat-turn" data-status={status}>
      <p className={status === "failed" ? "problem" : "quiet"} role={status === "failed" ? "alert" : "status"}>{words}{" "}
        {IN_GRAPH[status] !== undefined && <button type="button" className="link-button" data-testid="bridge-chat-turn-graph" onClick={open}>{IN_GRAPH[status]}</button>}
      </p>
    </li>
  );
}

/** The conversation, top to bottom; a reply with its headings, lists and bold words (render/Markdown.tsx reads no HTML), and a tool call opens to its arguments and result. */
export function LangChainTranscript({ items, turn, rerun, edit, ui }: {
  readonly items: readonly LangChainChatItem[]; readonly turn?: TurnState | undefined; readonly rerun?: RerunOffer | undefined; readonly edit?: EditOffer | undefined;
  readonly ui?: TranscriptUi | undefined;
}): ReactElement {
  // The newest words are in view when the chat opens, when a message is added and while an answer grows, as long as the reader is at the end. Once
  // they scroll up the view stays where they are; a message of their own brings the end back (as in chat/Transcript.tsx).
  const scroller = useRef<HTMLDivElement>(null), column = useRef<HTMLDivElement>(null);
  const follows = useRef(true), touched = useRef(false), count = useRef(items.length), place = useRef(0);
  const toEnd = () => { const box = scroller.current; if (follows.current && box !== null) { box.scrollTop = box.scrollHeight; place.current = box.scrollTop; } };
  const end = `${items.length}:${items.at(-1)?.key ?? ""}:${turn?.status ?? ""}`;
  useEffect(() => {
    if (items.length > count.current && items.at(-1)?.kind === "user") follows.current = true;
    count.current = items.length;
    toEnd();
  }, [end]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const target = column.current;
    if (target === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => toEnd());
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  // Only a scroll that the reader made decides; the view's own do not. The browser tells of those a moment later, when a fast answer has already
  // grown again: the distance to the end alone would then look like a reader who left it. So a way up leaves the end, also the first small step of
  // one, which the growing answer would undo; a text that got shorter moves the place up too, but to the end.
  const intent = () => { touched.current = true; };
  const scrolled = () => {
    const box = scroller.current;
    if (box === null) return;
    const up = box.scrollTop < place.current;
    place.current = box.scrollTop;
    if (!touched.current) return;
    const left = box.scrollHeight - box.scrollTop - box.clientHeight;
    if (up && left > 1) follows.current = false;
    else if (left < 32) follows.current = true;
  };
  return (
    <div className="chat-scroll" ref={scroller} data-testid="chat-transcript" tabIndex={-1} onScroll={scrolled} onWheel={intent} onTouchMove={intent} onPointerDown={intent} onKeyDown={intent}>
      <div className="chat-column" ref={column}>
        <ol className="chat-list" aria-label="Chat">
          {items.map((item) => <TranscriptItem key={item.key} item={item} rerun={rerun} edit={edit} ui={ui} />)}
          {turn !== undefined && <TurnLine {...turn} />}
        </ol>
        {ui !== undefined && <ChatUiMessages entryId={ui.entryId} items={ui.messages.loose} ui={ui.entryUi} />}
      </div>
    </div>
  );
}

/** The run's UI messages by chat message, and the entry's bundles to draw them with (undefined while they are read). */
interface TranscriptUi {
  readonly entryId: string;
  readonly entryUi: StudioEntryUi | undefined;
  readonly messages: GroupedUiMessages;
}

/**
 * What "Rerun from here" (and "Edit") needs: the shown run, each message's checkpoint (by its place in the run's messages), and
 * where to go on.
 */
interface EditOffer extends Omit<RerunOffer, "points"> {
  readonly threadId: string;
  readonly points: ReadonlyMap<number, EditPoint>;
}
interface RerunOffer {
  readonly runId: string;
  readonly points: ReadonlyMap<number, string>;
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly started: (run: { readonly id: string; readonly threadId?: string | null }) => void;
  /** How many messages the run has: each action names its message's place, so equal texts still sound different. */
  readonly total: number;
}

/** The message as a screen reader hears it on its Rerun action: its place, who said it, and how it starts. */
function rerunLabel(item: LangChainChatItem, total: number): string {
  const who = item.kind === "user" ? "your message" : item.kind === "agent" ? "reply" : item.kind === "system" ? "system message" : "tool result";
  const text = item.kind === "agent" && item.text === "" ? "" : item.text.trim().replace(/\s+/g, " ");
  const place = `message ${String(messageIndexOf(item) + 1)} of ${String(total)}, ${who}`;
  return text === "" ? place : `${place}, ${text.length > 40 ? `${text.slice(0, 40)}…` : text}`;
}

function TranscriptItem({ item, rerun, edit, ui }: {
  readonly item: LangChainChatItem; readonly rerun: RerunOffer | undefined; readonly edit: EditOffer | undefined; readonly ui: TranscriptUi | undefined;
}): ReactElement {
  const messageId = messageIdOf(item);
  const own = ui === undefined || messageId === undefined ? null
    : <ChatUiMessages entryId={ui.entryId} items={ui.messages.byMessage.get(messageId)} ui={ui.entryUi} />;
  const checkpointId = rerun?.points.get(messageIndexOf(item));
  const action = rerun === undefined || checkpointId === undefined ? null
    : <RerunFromHere key={`${rerun.runId}:${checkpointId}`} runId={rerun.runId} checkpointId={checkpointId} label={rerunLabel(item, rerun.total)} onStarted={rerun.started} busy={rerun.busy} setBusy={rerun.setBusy} />;
  switch (item.kind) {
    case "user": {
      const editAt = edit?.points.get(messageIndexOf(item));
      return (
        <li className="chat-message chat-user" data-testid="chat-message" data-role="user">
          <div className="chat-bubble" data-testid="chat-text">{item.text}</div>
          <ItemImages item={item} />
          {own}
          {action}
          {edit !== undefined && editAt !== undefined && editAt.asNode === undefined && (
            <p className="quiet" data-testid="chat-edit-unknown">Studio can't tell which step wrote this message, so it can't edit it here.</p>
          )}
          {edit !== undefined && editAt !== undefined && editAt.asNode !== undefined && (
            <EditMessage key={`${edit.runId}:${editAt.checkpointId}`} threadId={edit.threadId} point={editAt} text={item.text} label={rerunLabel(item, edit.total)}
              onStarted={edit.started} busy={edit.busy} setBusy={edit.setBusy} />
          )}
        </li>
      );
    }
    case "system":
      return (
        <li className="chat-message chat-system" data-testid="chat-message" data-role="system">
          <p className="quiet chat-system-line" data-testid="chat-text"><span className="section-title">System</span> {item.text}</p>
          <ItemImages item={item} />
          {own}
          {action}
        </li>
      );
    case "tool":
      return (
        <li className="chat-message chat-agent" data-testid="chat-message" data-role="tool">
          <span className="quiet">Result of <code>{item.name}</code></span>
          <div className={item.ok ? "chat-bubble" : "chat-bubble problem"} data-testid="chat-text">{item.text}</div>
          <ItemImages item={item} />
          {own}
          {action}
        </li>
      );
    case "agent":
      return (
        <li className="chat-message chat-agent" data-testid="chat-message" data-role="agent">
          {item.toolCalls.length > 0 && (
            <ul className="chat-calls" aria-label="Tool calls" data-testid="chat-tool-calls">
              {item.toolCalls.map((call) => <ToolCallRow key={call.id} call={call} pending />)}
            </ul>
          )}
          {item.text !== "" && <div className="chat-bubble" data-testid="chat-text"><Markdown text={item.text} /></div>}
          <ItemImages item={item} />
          {own}
          {action}
        </li>
      );
  }
}

/** A message's inline images (data URLs only: a remote source is never shown or fetched). */
function ItemImages({ item }: { readonly item: LangChainChatItem }): ReactElement | null {
  if (item.images === undefined || item.images.length === 0) return null;
  return (
    <div className="chat-images">
      {item.images.map((image, at) => <img key={at} className="chat-image" src={image.src} alt={`Image ${String(at + 1)} in this message`} data-testid="chat-image" />)}
    </div>
  );
}

/** The message box: a message is one run on the thread and the route moves to it; while a run answers, Send is Stop. */
function BridgeComposer({ threadId, title, entry, navigate, route, onSent }: {
  readonly onSent: (sent: { readonly runId: string; readonly item: LangChainChatItem }) => void;
  readonly route: EntryViewProps["route"]; readonly threadId: string; readonly title: string; readonly entry: StudioEntry | undefined; readonly navigate: EntryViewProps["navigate"];
}): ReactElement {
  const { connection } = useConnection();
  const { project } = useProject();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [pausedAt, setPausedAt] = useState<string | undefined>();
  const answering = answeringRunOf(project, threadId);
  // A refused send is superseded by a confirmed resume, just like the regular chat composer.
  useEffect(() => {
    let mode = deploymentStopView().mode;
    return subscribeDeploymentStop(() => {
      const next = deploymentStopView().mode;
      if (next === "running" && mode !== next) setProblem(undefined);
      mode = next;
    });
  }, []);
  // Keyed per entry and thread: a send that settles after the person moved on neither moves the route back nor speaks.
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const latest = useRef(project); latest.current = project;
  const send = useCallback(async (message: string, images: readonly StudioChatImage[]): Promise<boolean> => {
    setSending(true);
    setProblem(undefined);
    setPausedAt(undefined);
    try {
      // No `after`: a graph thread has no chat turns to follow; the server takes the thread's newest run.
      const run = await connection.call((api) => api.sendChatMessage(threadId, { message, ...(images.length > 0 ? { images } : {}) }, { background: true }));
      if (alive.current) {
        onSent({ runId: run.id, item: { kind: "user", key: "sent", text: message, ...(images.length > 0 ? { images: images.map(({ mediaType, data }) => ({ mediaType, src: `data:${mediaType};base64,${data}` })) } : {}) } });
        navigate({ kind: "thread", threadId, runId: run.id, xray: 0, view: "transcript" });
      }
      return true;
    } catch (error) {
      if (!alive.current) return false;
      const paused = pausedRunOfRefusal(error, pausedRunOf(latest.current, threadId));
      setPausedAt(paused);
      setProblem(sendRefusal(error, paused !== undefined));
      return false;
    } finally { if (alive.current) setSending(false); }
  }, [connection, navigate, threadId, onSent]);
  const stop = useCallback(() => {
    if (answering === undefined) return;
    void connection.call((api) => api.cancel(answering)).catch((error: unknown) => setProblem(sendRefusal(error, false)));
  }, [connection, answering]);
  const undoOffered = answering !== undefined && takesStopAndUndo(entry)
    && connection.info?.store.deletesRuns !== false && runUndoable(project, answering);
  // One undo at a time; its late answer moves or speaks only while the person is still on this thread.
  const routeNow = useRef(route);
  routeNow.current = route;
  const undoBusy = useRef(false);
  const undo = useCallback((): void | Promise<void> => {
    if (answering === undefined) return;
    setProblem(undefined);
    return undoTurn({
      busy: undoBusy, cancel: () => connection.call((api) => cancelWithUndo(api, answering)),
      stillHere: () => alive.current && routeNow.current.kind === "thread" && routeNow.current.threadId === threadId,
      leave: () => navigate({ kind: "thread", threadId, runId: undefined, xray: 0, view: "transcript" }), fail: setProblem
    });
  }, [connection, answering, navigate, threadId]);
  return (
    <>
      <Composer images entryId={entry?.id} thread={threadId} title={title} answering={answering !== undefined} sending={sending} problem={problem} onSend={send} onStop={stop}
        onStopAndUndo={undoOffered ? undo : undefined} />
      {problem === PAUSED_COPY && pausedAt !== undefined && (
        <p className="chat-note"><button type="button" className="link-button" onClick={() => navigate(pauseRoute(threadId, pausedAt))}
          data-testid="chat-open-pause">Open the graph</button></p>
      )}
    </>
  );
}
