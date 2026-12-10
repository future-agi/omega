// A run's subagents (behind the run's ⋯ menu): the sessions the turn started or had refused, as a tree of child runs
// under the run, each session's own spawns under it. Each row says its status, its task, its profile and how long it
// ran; a refused row says its message, and a spawn refused for the concurrency limit adds a copyable `maxConcurrent` line below the tree. A parent row folds its own spawns away (its chevron, or Left and Right); a row
// opens its session's detail in place (profile, runtime, who started it, times, exit code, the output preview where
// the trace keeps one, a refusal's code and a link to the limits' docs), and a child that is an Omega run of its own
// links to that run's view. The tree is one tab stop: Up, Down, Home and End move, Left goes to the parent or folds,
// Right unfolds or goes to the first child, Enter and Space open the detail. On open, focus moves to the first row (or
// to the row a link names, opened). Esc closes the open detail first, then the panel. Nothing shows a command, its
// arguments or env: the read carries none. A failed row says its failure code or exit code, not its stderr. With no
// subagent, the panel says how many spawn tool calls were not allowed and why (the trace tree's tool calls), else that
// the run started none. Copy link keeps the page's place: the thread's route on a thread, the entry's otherwise. A
// child with no end recorded when the turn ended says "Still running when the turn ended" and how long it had run by
// the turn's end (the trace tree's `endedAt`); a child whose end the trace records shows that end. While a child has a
// start and no end, the panel reads the tree every 2 s (paused in a hidden tab), until 30 minutes after that child's own
// start (subagent-follow.ts). A child still running after its turn says "Running after the turn ended" and how long it
// has run so far, ticking; one that ends after its turn says "Finished after the turn" (or Failed, Timed out, Cancelled)
// with its recorded duration, live and on reload; one with no end past the 30 minutes says "Status unknown since <time of
// the read>" and "No end recorded". Spawn calls that no approval hook answered also get the line to change, with a Copy
// button (subagent-fix-snippet.tsx). Under 1200 px the
// panel is a modal over a scrim (subagent-modal.ts). A spawn approved while the panel is open (its card here, or Chat's)
// reads "Starting subagent…" in place of the empty words, the tree read at once and every moment until the child shows
// (subagent-follow.ts useStartingFollow); focus goes to that row as the card goes, then to the child's row.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode } from "react";
import type { StudioSubagent } from "@omega/studio-protocol/client";
import { ownsModalFocus } from "../app/modal-stack.js";
import type { DrawerProps } from "../app/registry.js";
import { TRACE_FOLLOW_MS, useRunTrace } from "../calls/useRunTrace.js";
import { Icon } from "../icons/icons.js";
import { routeHash, subagentDeepLink } from "../router/routes.js";
import { FixSnippet, subagentCapSnippet } from "./subagent-fix-snippet.js";
import { useStartingFollow, useSubagentFollow } from "./subagent-follow.js";
import { SUBAGENTS_SCRIM_ATTRIBUTE, useSubagentsModal } from "./subagent-modal.js";
import { SUBAGENT_DOCS_OPTIONS_URL, SUBAGENT_DOCS_STUDIO_URL } from "./subagent-docs.js";
import {
  subagentLive, subagentMessageWords, subagentNoneWords, subagentRejectedAll, subagentRows, subagentsRunningAt,
  subagentSpawnCallsNotAllowed, subagentStartedByWords, subagentStatusWords, subagentTaskWords, subagentTookWords,
  type SubagentRow, type SubagentSpawnCallsNotAllowed, type SubagentTimes
} from "./subagent-rows.js";
import { conversationSubagentTurns, type ConversationSubagentTurn } from "./conversation-turns.js";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { SpawnStartingRows, SubagentPending, useStartingSpawns, type StartingSpawn } from "./subagent-pending.js";
import { WAITING_FOCUS, usePendingSpawnAsks } from "./subagent-pending-asks.js";
import "./subagents.css";

export type LoadedSubagents = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string } |
  {
    readonly state: "ready"; readonly subagents: readonly StudioSubagent[]; readonly notAllowed?: SubagentSpawnCallsNotAllowed;
    /** When the turn's run ended (its trace tree's `endedAt`): how long a child with no end had run by then. */
    readonly turnEndedAt?: string | null;
    /** The time the rows read against, and when the tree was read (subagent-follow.ts); a child's words after its turn use them. */
    readonly times?: SubagentTimes;
  };

export function SubagentsDrawer({ close, entryId, runId, run, threadId, focus }: DrawerProps): ReactElement {
  const trace = useRunTrace(runId, run);
  const tree = trace.state === "ready" ? trace.tree.subagents ?? [] : [];
  // A child with a start and no end is followed (subagent-follow.ts).
  const follow = useSubagentFollow(trace, false);
  // While a spawn of this run waits for a person, the empty words ("started no subagents") stay away.
  const waiting = usePendingSpawnAsks(runId, threadId).length > 0;
  // Opened at the pending approval (the chip's "waiting for you"): its card takes focus, not the first row.
  const atWaiting = focus === WAITING_FOCUS;
  const notAllowed = trace.state === "ready" ? subagentSpawnCallsNotAllowed(trace.tree.nodes) : undefined;
  const loaded: LoadedSubagents = trace.state === "ready"
    ? {
        state: "ready", subagents: trace.tree.subagents ?? [], ...(notAllowed === undefined ? {} : { notAllowed }), turnEndedAt: trace.tree.endedAt,
        times: { turnEndedAt: trace.tree.endedAt, now: follow.now, readAt: follow.readAt }
      }
    : trace;
  // A spawn approved while the panel is open: "Starting subagent…" until the tree has its child, whose row then takes focus.
  const { starting, settle } = useStartingSpawns(runId, threadId);
  const [childFocus, setChildFocus] = useState<string | undefined>(undefined);
  const settled = useCallback((id: string, childId: string | undefined) => { settle(id); if (childId !== undefined) setChildFocus(childId); }, [settle]);
  const still = useStartingFollow(trace.reload, startingRead(trace.state === "ready", tree, notAllowed), starting, settled);
  // A spawn rejected while the panel is open: the tree is read until it counts the call, the empty words held back till
  // then; focus that fell with the card (to the page's body) goes to the words.
  const rejecting = useRejected(starting);
  const empty = loaded.state === "ready" && loaded.subagents.length === 0;
  // Esc while focus is in the panel is the panel's (the tree closes an open detail first); with focus elsewhere, the
  // page's drawer host handles it. Handled once: the tree's own Esc stops here.
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  return (
    <SubagentsPanel label="Subagents" close={close} onKeyDown={onKeyDown}>
      <header className="drawer-head">
        <h2 className="panel-title">Subagents</h2>
        <button type="button" className="icon-button" aria-label="Close the subagents" onClick={close} data-testid="drawer-close">
          <Icon name="cross" />
        </button>
      </header>
      <div className="drawer-body">
        <SubagentPending runId={runId} threadId={threadId} focusCard={atWaiting} />
        <SpawnStartingRows starting={still} />
        {!(empty && (still.length > 0 || (waiting && (notAllowed?.count ?? 0) === 0))) &&
          <SubagentsBody loaded={loaded} entryId={entryId} runId={runId} threadId={threadId} focus={atWaiting ? undefined : focus} close={close}
            takeFocus={!atWaiting || !waiting} focusRow={childFocus} focusWords={rejecting} />}
      </div>
    </SubagentsPanel>
  );
}

/** Whether a spawn was rejected while the panel is open (latched): the empty words then take focus that fell to the page's body. */
function useRejected(starting: readonly StartingSpawn[]): boolean {
  const [rejected, setRejected] = useState(false);
  if (!rejected && starting.some((spawn) => spawn.rejected === true)) setRejected(true);
  return rejected;
}

/** Focus that fell to the page's body (a decided card left) goes to `target`, when `when`; focus elsewhere stays. */
function useFocusFallen(target: { readonly current: HTMLElement | null }, when: boolean, key: string): void {
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (when && (active === null || active === document.body)) target.current?.focus();
  }, [target, when, key]);
}

/** The tree as an approved spawn's follow reads it (subagent-follow.ts StartingRead). */
function startingRead(ready: boolean, tree: readonly StudioSubagent[], notAllowed: SubagentSpawnCallsNotAllowed | undefined) {
  return { ready, ids: subagentRows(tree).map((row) => row.node.id), refused: notAllowed?.count ?? 0 };
}

/** The scrim under a modal panel (the drawer is at z-index 25), styled here so the page's first load carries none of it. */
const SCRIM = { position: "fixed", inset: 0, zIndex: 24, background: "var(--scrim)" } as const;

/** The panel's frame: beside the chat from 1200 px; narrower, a modal over a scrim that closes it (subagent-modal.ts). */
function SubagentsPanel({ label, scope, close, onKeyDown, children }: {
  readonly label: string; readonly scope?: string; readonly close: () => void; readonly onKeyDown: (event: ReactKeyboardEvent) => void; readonly children: ReactNode;
}): ReactElement {
  const root = useRef<HTMLElement>(null);
  const modal = useSubagentsModal(root, close);
  useEffect(() => {
    const panel = root.current;
    if (ownsModalFocus(panel) && !panel.contains(document.activeElement)) panel.querySelector<HTMLButtonElement>(".drawer-head button")?.focus();
  }, []);
  return (
    <>
      {modal && <div className="subagents-scrim" data-testid="subagents-scrim" {...{ [SUBAGENTS_SCRIM_ATTRIBUTE]: "" }} aria-hidden="true" style={SCRIM} onClick={close} />}
      <aside ref={root} className="drawer" role="dialog" aria-label={label} {...(modal ? { "aria-modal": true } : {})} data-testid="subagents-drawer"
        {...(scope === undefined ? {} : { "data-scope": scope })} data-modal={modal} onKeyDown={onKeyDown}>
        {children}
      </aside>
    </>
  );
}

export interface SubagentsBodyProps {
  readonly loaded: LoadedSubagents;
  readonly entryId: string;
  /** The run the subagents belong to: its rows copy a link to themselves. */
  readonly runId?: string | undefined;
  /** The thread the page shows, if any: a row's copied link opens this thread. */
  readonly threadId?: string | undefined;
  /** A subagent to show first (its session id or row id): selected, opened and focused. */
  readonly focus?: string | undefined;
  /** Closes the panel: Esc on a row with no open detail. */
  readonly close?: (() => void) | undefined;
  /** On open, focus moves to the first row (default); a conversation's older turns leave it to the latest. */
  readonly takeFocus?: boolean;
  /** A row to move focus to (an approved spawn's child, once the tree has it) when focus is on no element. */
  readonly focusRow?: string | undefined;
  /** The empty words take focus that fell to the page's body (a spawn rejected while the panel is open). */
  readonly focusWords?: boolean;
}

export function SubagentsBody({ loaded, entryId, runId, threadId, focus, close, takeFocus = true, focusRow, focusWords = false }: SubagentsBodyProps): ReactElement {
  if (loaded.state === "loading") return <p className="muted subagents-note">Reading the subagents…</p>;
  if (loaded.state === "failed") {
    return <p className="muted subagents-note">{loaded.message === "No turn is selected." ? loaded.message : `Couldn't read the subagents: ${loaded.message}`}</p>;
  }
  if (loaded.subagents.length === 0) return <SubagentsEmpty notAllowed={loaded.notAllowed} focusWords={focusWords} />;
  // A spawn refused for the concurrency limit: the option to raise, to copy, under the tree that lists the refusal.
  const capped = loaded.subagents.find((node) => node.code === "subagent_concurrency_limit");
  return (
    <>
      <SubagentTree rows={subagentRows(loaded.subagents)} entryId={entryId} runId={runId} threadId={threadId} focus={focus} close={close}
        turnEndedAt={loaded.turnEndedAt ?? null} times={loaded.times} takeFocus={takeFocus} focusRow={focusRow} />
      {capped !== undefined && <FixSnippet text={subagentCapSnippet(capped.message)} />}
    </>
  );
}

/** A tree with no rows: the spawn calls not allowed and why, else that none started, and how subagents reach Studio. */
function SubagentsEmpty({ notAllowed: calls, focusWords }: { readonly notAllowed: SubagentSpawnCallsNotAllowed | undefined; readonly focusWords: boolean }): ReactElement {
  const notAllowed = (calls?.count ?? 0) > 0;
  // A person's own rejection needs no setup: the hooks hint is for a spawn no approval hook could answer.
  const rejected = subagentRejectedAll(calls);
  const words = subagentNoneWords(calls);
  const note = useRef<HTMLParagraphElement>(null);
  useFocusFallen(note, focusWords, words);
  return (
    <div className="subagents-empty" data-testid="subagents-empty">
      <p ref={note} tabIndex={-1} className="muted subagents-note" data-not-allowed={notAllowed} data-rejected={rejected}>{words}</p>
      {!rejected && (
        <p className="muted subagents-note">
          {notAllowed
            ? "A spawn tool asks for approval before it starts a subagent: in Studio, build the app with Studio's hooks to approve it in the chat."
            : "Subagents appear here when their tools or supervisor record to the app's trace."}{" "}
          <a href={SUBAGENT_DOCS_STUDIO_URL} target="_blank" rel="noreferrer">How subagents reach Studio</a>
        </p>
      )}
      {notAllowed && !rejected && <FixSnippet />}
    </div>
  );
}

interface SubagentTreeProps {
  readonly rows: readonly SubagentRow[];
  readonly entryId: string;
  readonly runId: string | undefined;
  readonly threadId: string | undefined;
  readonly focus: string | undefined;
  readonly close: (() => void) | undefined;
  readonly turnEndedAt: string | null;
  readonly times: SubagentTimes | undefined;
  readonly takeFocus: boolean;
  readonly focusRow: string | undefined;
}

/** The rows a folded parent leaves showing: a folded parent's own spawns, at any depth, are hidden. */
function shownRows(rows: readonly SubagentRow[], folded: ReadonlySet<string>): SubagentRow[] {
  const shown: SubagentRow[] = [];
  let hideBelow: number | undefined;
  for (const row of rows) {
    if (hideBelow !== undefined && row.depth > hideBelow) continue;
    hideBelow = folded.has(row.node.id) && row.node.children.length > 0 ? row.depth : undefined;
    shown.push(row);
  }
  return shown;
}

function SubagentTree({ rows, entryId, runId, threadId, focus, close, turnEndedAt, times, takeFocus, focusRow }: SubagentTreeProps): ReactElement {
  // The tab stop follows a session, not a position: rows a live run adds above it leave it where it was.
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const items = useRef(new Map<string, HTMLLIElement>());
  const pendingFocus = useRef<string | undefined>(undefined);
  const visible = shownRows(rows, folded);
  const nested = rows.some((row) => row.node.children.length > 0);
  const found = visible.findIndex((row) => row.node.id === activeId);
  const active = found === -1 ? 0 : found;

  // On open (and when a link names another subagent): the named row selected, opened and focused, or the first row.
  useEffect(() => {
    const target = focus === undefined ? undefined : rows.find((row) => row.node.id === focus || row.node.sessionId === focus);
    if (target !== undefined) {
      const id = target.node.id;
      const above = new Set<string>();
      for (let parent = target.parent; parent !== null; parent = rows.find((row) => row.node === parent)?.parent ?? null) above.add(parent.id);
      setFolded((current) => new Set([...current].filter((item) => !above.has(item))));
      setOpen((current) => new Set([...current, id]));
      setActiveId(id);
      pendingFocus.current = id;
    } else if (takeFocus) {
      pendingFocus.current = rows[0]?.node.id;
    }
    // Rows that a live run adds later do not move focus again: only the panel opening or a new link does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);
  // An approved spawn's child: its row takes the tab stop, and focus when focus fell with the starting row it replaces.
  useEffect(() => {
    const target = focusRow === undefined ? undefined : rows.find((row) => row.node.id === focusRow);
    if (target === undefined) return;
    const above = new Set<string>();
    for (let parent = target.parent; parent !== null; parent = rows.find((row) => row.node === parent)?.parent ?? null) above.add(parent.id);
    if (above.size > 0) setFolded((current) => new Set([...current].filter((item) => !above.has(item))));
    setActiveId(target.node.id);
    const active = document.activeElement;
    if (active === null || active === document.body) pendingFocus.current = target.node.id;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRow]);
  useEffect(() => {
    const id = pendingFocus.current;
    const element = id === undefined ? undefined : items.current.get(id);
    if (element === undefined) return;
    pendingFocus.current = undefined;
    element.scrollIntoView?.({ block: "nearest" });
    element.focus();
  });

  const setDetail = (id: string, shown: boolean) => setOpen((current) => {
    const next = new Set(current);
    if (shown) next.add(id); else next.delete(id);
    return next;
  });
  const setFold = (id: string, fold: boolean) => setFolded((current) => {
    const next = new Set(current);
    if (fold) next.add(id); else next.delete(id);
    return next;
  });
  const moveTo = (id: string) => {
    setActiveId(id);
    items.current.get(id)?.focus();
  };
  const onKey = (event: ReactKeyboardEvent, index: number) => {
    const { node, parent } = visible[index]!;
    if (event.key === "Escape") {
      // The open detail closes first, focus on its row; with none open, the panel closes. Handled here once.
      event.preventDefault();
      event.stopPropagation();
      const last = [...open].at(-1);
      if (open.has(node.id)) {
        setDetail(node.id, false);
        moveTo(node.id);
      } else if (last !== undefined) {
        setDetail(last, false);
        moveTo(last);
      } else close?.();
      return;
    }
    if (event.target !== event.currentTarget) return;
    const parentRow = node.children.length > 0;
    const isFolded = folded.has(node.id);
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setDetail(node.id, !open.has(node.id)); return; }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (parentRow && !isFolded) setFold(node.id, true);
      else if (parent !== null) moveTo(parent.id);
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (parentRow && isFolded) setFold(node.id, false);
      else if (parentRow) moveTo(node.children[0]!.id);
      return;
    }
    const moves: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: visible.length - 1 };
    const target = Object.hasOwn(moves, event.key) ? moves[event.key] : undefined;
    if (target === undefined || target < 0 || target >= visible.length) return;
    event.preventDefault();
    moveTo(visible[target]!.node.id);
  };
  return (
    <ol className="subagent-tree" role="tree" aria-label="Subagents" data-testid="subagent-tree">
      {visible.map(({ depth, node, parent }, index) => {
        const opened = open.has(node.id);
        const parentRow = node.children.length > 0;
        const expanded = parentRow && !folded.has(node.id);
        return (
          <li key={node.id} className="subagent" role="treeitem" aria-level={depth + 1} aria-selected={opened} data-open={opened} data-id={node.id}
            {...(parentRow ? { "aria-expanded": expanded } : {})} tabIndex={index === active ? 0 : -1}
            data-status={node.status} data-depth={depth} data-testid="subagent-row"
            style={{ paddingInlineStart: `${Math.min(depth, 4) * 14}px`, ["--subagent-depth" as string]: Math.min(depth, 4) }}
            ref={(element) => { if (element === null) items.current.delete(node.id); else items.current.set(node.id, element); }}
            onFocus={(event) => { if (event.target === event.currentTarget) setActiveId(node.id); }}
            onClick={(event) => { if ((event.target as HTMLElement).closest(".subagent-detail") === null) { setActiveId(node.id); setDetail(node.id, !opened); } }}
            onKeyDown={(event) => onKey(event, index)}>
            <div className="subagent-row">
              <span className="subagent-line">
                {parentRow ? (
                  <button type="button" className="subagent-chevron" tabIndex={-1} data-expanded={expanded}
                    aria-label={expanded ? "Hide its subagents" : "Show its subagents"}
                    onClick={(event) => { event.stopPropagation(); setActiveId(node.id); setFold(node.id, expanded); }}>
                    <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                  </button>
                ) : nested ? <span className="subagent-chevron-space" aria-hidden="true" /> : null}
                <span className="subagent-status" data-status={node.status} data-live={subagentLive(node, times)}>{subagentStatusWords(node, times)}</span>
                <span className="subagent-profile">{node.profileName ?? "Unnamed profile"}</span>
                <span className="subagent-took">{subagentTookWords(node, turnEndedAt, times)}</span>
              </span>
              <span className="subagent-task">{subagentTaskWords(node)}</span>
              {node.status === "refused" && node.message !== null && <span className="subagent-message">{subagentMessageWords(node.message)}</span>}
            </div>
            {opened && <SubagentDetail node={node} parent={parent} entryId={entryId} runId={runId} threadId={threadId} turnEndedAt={turnEndedAt} times={times} />}
          </li>
        );
      })}
    </ol>
  );
}

export { conversationSubagentTurns } from "./conversation-turns.js";

export interface ConversationSubagentsProps {
  readonly close: () => void;
  readonly entryId: string;
  readonly threadId: string | undefined;
  /** The conversation's transcript as shown: its replies are the turns, latest first (conversation-turns.ts). */
  readonly messages?: readonly StudioChatMessage[];
  /** The turns themselves, latest first, where the caller has them. */
  readonly turns?: readonly ConversationSubagentTurn[];
}

/** A turn's read: its tree has rows, it had only spawn calls not allowed, it had none, or the read failed. */
type TurnRead = { readonly state: "loading" | "none" | "notAllowed" } | { readonly state: "rows"; readonly running: boolean } |
  { readonly state: "failed"; readonly message: string };

/**
 * A conversation's subagents (Chat's ⋯ > Subagents, and Alt+S): each turn that started subagents or had spawn calls
 * not allowed, latest first, under its turn's name, as that turn's run's panel lists them. Turns with none are left
 * out; with none in any turn, the panel says so (of the latest CONVERSATION_TURNS_READ turns, when it reads no more).
 * The groups show once every turn has been read, and stay: a turn added later (a send) shows its group when read. On
 * open, focus moves once to the first group's first row, else to the panel's title. The turns with a subagent still
 * running come first, then the rest, latest first; that order is set when the groups first show, and a turn added later
 * goes on top. Esc closes an open detail first, then the panel. When no turn could be read, the panel says why once.
 * Opened while a spawn waits (Alt+S), focus goes to its card instead, and stays there as the turns are read. A spawn
 * approved while it is open reads "Starting subagent…" until its turn's tree has the child, whose row then takes focus.
 */
export function ConversationSubagentsDrawer({ close, entryId, threadId, messages = [], turns: given }: ConversationSubagentsProps): ReactElement {
  const turns = given ?? conversationSubagentTurns(messages);
  const replies = given?.length ?? new Set(messages.flatMap((message) => (message.role === "agent" && message.runId !== "" ? [message.runId] : []))).size;
  const cut = replies > turns.length;
  const [reads, setReads] = useState<Readonly<Record<string, TurnRead>>>({});
  const report = useCallback((runId: string, read: TurnRead) => setReads((current) => {
    const was = current[runId];
    const same = was !== undefined && was.state === read.state && (was.state !== "failed" || (read.state === "failed" && was.message === read.message)) &&
      (was.state !== "rows" || (read.state === "rows" && was.running === read.running));
    return same ? current : { ...current, [runId]: read };
  }), []);
  const stateOf = (runId: string) => reads[runId]?.state ?? "loading";
  const known = turns.every((turn) => stateOf(turn.runId) !== "loading");
  // While a spawn of this conversation waits for a person, the empty words stay away; opened then, its card takes focus.
  const waiting = usePendingSpawnAsks(undefined, threadId).length > 0;
  const [cardFirst] = useState(waiting);
  // A spawn approved while the panel is open: "Starting subagent…" until its turn's tree has the child.
  const { starting: approved, settle } = useStartingSpawns(undefined, threadId);
  const starting = approved.filter((spawn) => turns.some((turn) => turn.runId === spawn.runId));
  // A spawn rejected while the panel is open: its turn's tree is read until it counts the call (TurnSubagents), the
  // empty words held back till then; focus that fell with the card goes to the words.
  const rejecting = useRejected(starting);
  const [childFocus, setChildFocus] = useState<{ readonly runId: string; readonly id: string } | undefined>(undefined);
  const settled = useCallback((runId: string, id: string, childId: string | undefined) => {
    settle(id);
    if (childId !== undefined) setChildFocus({ runId, id: childId });
  }, [settle]);
  // Latched: once every turn has been read the groups show, and a later turn's read does not hide them again; their
  // order (running first) and the turn that takes focus are chosen then, once.
  const [shown, setShown] = useState<{ readonly focus: string | undefined; readonly order: readonly string[] } | undefined>(undefined);
  useEffect(() => {
    if (shown !== undefined || !known) return;
    const runs = (turn: ConversationSubagentTurn) => { const read = reads[turn.runId]; return read?.state === "rows" && read.running; };
    const order = [...turns.filter(runs), ...turns.filter((turn) => !runs(turn))].map((turn) => turn.runId);
    setShown({ focus: cardFirst ? undefined : order.find((runId) => stateOf(runId) === "rows"), order });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, shown]);
  // Turns added after the order was set (a send) go on top, latest first.
  const placed = shown === undefined ? turns
    : [...turns.filter((turn) => !shown.order.includes(turn.runId)),
       ...shown.order.flatMap((runId) => turns.filter((turn) => turn.runId === runId))];
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (shown !== undefined && shown.focus === undefined && !cardFirst) title.current?.focus(); }, [shown, cardFirst]);
  const states = turns.map((turn) => stateOf(turn.runId));
  const none = shown !== undefined && !waiting && starting.length === 0 && states.every((state) => state === "none");
  const noneWords = useRef<HTMLParagraphElement>(null);
  useFocusFallen(noneWords, none && rejecting, "");
  const failures = turns.map((turn) => reads[turn.runId]).filter((read): read is Extract<TurnRead, { state: "failed" }> => read?.state === "failed");
  const allFailed = shown !== undefined && turns.length > 0 && failures.length === turns.length;
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  return (
    <SubagentsPanel label="Subagents of this chat" scope="conversation" close={close} onKeyDown={onKeyDown}>
      <header className="drawer-head">
        <h2 className="panel-title" tabIndex={-1} ref={title}>Subagents</h2>
        <button type="button" className="icon-button" aria-label="Close the subagents" onClick={close} data-testid="drawer-close">
          <Icon name="cross" />
        </button>
      </header>
      <div className="drawer-body">
        <SubagentPending threadId={threadId} focusCard={cardFirst} />
        <SpawnStartingRows starting={starting} />
        {shown === undefined && <p className="muted subagents-note">Reading the subagents…</p>}
        {allFailed && <p className="muted subagents-note" data-testid="subagents-failed">{`Couldn't read the subagents: ${failures[0]!.message}`}</p>}
        {none && (
          <div className="subagents-empty" data-testid="subagents-empty">
            <p ref={noneWords} tabIndex={-1} className="muted subagents-note">
              {cut ? `None of the latest ${turns.length} turns of this conversation started a subagent.` : "No turn of this conversation started a subagent."}
            </p>
            <p className="muted subagents-note">
              Subagents appear here when their tools or supervisor record to the app&apos;s trace.{" "}
              <a href={SUBAGENT_DOCS_STUDIO_URL} target="_blank" rel="noreferrer">How subagents reach Studio</a>
            </p>
          </div>
        )}
        {placed.map((turn) => (
          <TurnSubagents key={turn.runId} turn={turn} entryId={entryId} threadId={threadId} close={close} shown={shown !== undefined && !allFailed}
            takeFocus={turn.runId === shown?.focus} report={report} starting={starting} onSettled={settled} focusWords={rejecting}
            focusRow={childFocus?.runId === turn.runId ? childFocus.id : undefined} />
        ))}
        {cut && shown !== undefined && !none && (
          <p className="muted subagents-note" data-testid="subagents-turns-cut">{`Showing the latest ${turns.length} turns of this chat.`}</p>
        )}
      </div>
    </SubagentsPanel>
  );
}

interface TurnSubagentsProps {
  readonly turn: ConversationSubagentTurn;
  readonly entryId: string;
  readonly threadId: string | undefined;
  readonly close: () => void;
  /** The groups show (every turn has been read once). */
  readonly shown: boolean;
  /** This group takes focus when it first shows (the latest turn with rows, chosen once). */
  readonly takeFocus: boolean;
  readonly report: (runId: string, read: TurnRead) => void;
  /** The conversation's spawns approved while the panel is open: this turn's are followed until its tree has the child. */
  readonly starting: readonly StartingSpawn[];
  readonly onSettled: (runId: string, id: string, childId: string | undefined) => void;
  /** An approved spawn's child in this turn: its row takes focus (SubagentsBody focusRow). */
  readonly focusRow: string | undefined;
  /** A spawn was rejected while the panel is open: the empty words take focus that fell (SubagentsBody focusWords). */
  readonly focusWords: boolean;
}

/** One turn's group: its run's tree, followed while a child runs, as the run's own panel follows it. */
function TurnSubagents({ turn, entryId, threadId, close, shown, takeFocus, report, starting, onSettled, focusRow, focusWords }: TurnSubagentsProps): ReactElement | null {
  const trace = useRunTrace(turn.runId, undefined);
  const tree = trace.state === "ready" ? trace.tree.subagents ?? [] : [];
  const live = turn.status === "running" || turn.status === "starting" || turn.status === "queued" || turn.status === "waiting";
  const follow = useSubagentFollow(trace, live);
  const stillRunning = subagentsRunningAt(tree, follow.now) > 0;
  const notAllowed = trace.state === "ready" ? subagentSpawnCallsNotAllowed(trace.tree.nodes ?? []) : undefined;
  const state = trace.state === "loading" ? "loading" : trace.state === "failed" ? "failed"
    : tree.length > 0 ? "rows" : (notAllowed?.count ?? 0) > 0 ? "notAllowed" : "none";
  const message = trace.state === "failed" ? trace.message : "";
  const settled = useCallback((id: string, childId: string | undefined) => onSettled(turn.runId, id, childId), [onSettled, turn.runId]);
  useStartingFollow(trace.reload, startingRead(trace.state === "ready", tree, notAllowed), starting.filter((spawn) => spawn.runId === turn.runId), settled);
  useEffect(() => {
    report(turn.runId, state === "failed" ? { state, message } : state === "rows" ? { state, running: stillRunning } : { state });
  }, [report, turn.runId, state, message, stillRunning]);
  if (!shown || state === "none" || state === "loading" || trace.state === "loading") return null;
  const loaded: LoadedSubagents = trace.state === "ready"
    ? { state: "ready", subagents: tree, ...(notAllowed === undefined ? {} : { notAllowed }), turnEndedAt: trace.tree.endedAt, times: { turnEndedAt: trace.tree.endedAt, now: follow.now, readAt: follow.readAt } }
    : trace;
  return (
    <section className="subagents-turn" data-testid="subagents-turn" data-run-id={turn.runId} aria-label={turn.label}>
      <h3 className="subagents-turn-title">{turn.label}</h3>
      <SubagentsBody loaded={loaded} entryId={entryId} runId={turn.runId} threadId={threadId} close={close} takeFocus={takeFocus} focusRow={focusRow} focusWords={focusWords} />
    </section>
  );
}

interface SubagentDetailProps {
  readonly node: StudioSubagent;
  readonly parent: StudioSubagent | null;
  readonly entryId: string;
  readonly runId: string | undefined;
  readonly threadId: string | undefined;
  readonly turnEndedAt: string | null;
  readonly times: SubagentTimes | undefined;
}

/** A row's "Ended": its own end, else, for a child with no end when the turn ended, the turn's end. */
function endedWords(node: StudioSubagent, turnEndedAt: string | null, times: SubagentTimes | undefined): string {
  if (node.endedAt !== null) return clock(node.endedAt);
  if (subagentLive(node, times)) return "No end yet";
  if (node.status !== "interrupted") return "No end yet";
  return turnEndedAt === null ? "No end recorded" : `No end recorded; the turn ended at ${clock(turnEndedAt)}`;
}

function SubagentDetail({ node, parent, entryId, runId, threadId, turnEndedAt, times }: SubagentDetailProps): ReactElement {
  const refused = node.status === "refused";
  const facts: Array<readonly [string, string]> = [
    ["Profile", node.profileName ?? "Unnamed profile"],
    ["Runtime", node.runtime ?? "Unknown"],
    ["Status", subagentStatusWords(node, times)],
    ...(parent !== null ? [["Started by", subagentStartedByWords(parent)] as const] : []),
    ...(refused
      ? (node.endedAt !== null ? [["Refused at", clock(node.endedAt)] as const] : [])
      : [
          ["Started", node.startedAt === null ? "No start recorded" : clock(node.startedAt)] as const,
          ["Ended", endedWords(node, turnEndedAt, times)] as const,
          ["Took", subagentTookWords(node, turnEndedAt, times)] as const
        ]),
    ...(node.exitCode !== null ? [["Exit code", String(node.exitCode)] as const] : []),
    ...(node.code !== null ? [[refused ? "Refusal code" : "Failure code", node.code] as const] : []),
    ...(node.children.length > 0 ? [["Its own subagents", String(node.children.length)] as const] : [])
  ];
  return (
    <div className="subagent-detail" data-testid="subagent-detail">
      <dl className="subagent-facts">
        {facts.map(([term, value]) => (
          <div key={term} className="subagent-fact"><dt>{term}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {!refused && node.outputRecorded && (
        <div className="subagent-output-block">
          <span className="subagent-output-label">Output</span>
          {node.outputPreview === null || node.outputPreview === ""
            ? <span className="muted subagent-output-none">It wrote no output.</span>
            : <pre className="subagent-output" data-testid="subagent-output">{node.outputPreview}</pre>}
        </div>
      )}
      {!refused && !node.outputRecorded && node.startedByTool && (
        <p className="muted subagent-output-none">Output is not recorded for subagents started by a tool.</p>
      )}
      <div className="subagent-actions">
        {refused && <a className="subagent-docs-link" href={SUBAGENT_DOCS_OPTIONS_URL} target="_blank" rel="noreferrer">How to change the limit</a>}
        {node.childRunId !== null && (
          <a className="subagent-open-run" href={routeHash({ kind: "entry", entryId, runId: node.childRunId, xray: 0 })}>Open this run</a>
        )}
        {runId !== undefined && <CopySubagentLink href={subagentDeepLink(entryId, runId, node.id, threadId)} />}
      </div>
    </div>
  );
}

/** "Copy link": the page's address at this subagent (the Subagents panel open at its row). */
function CopySubagentLink({ href }: { readonly href: string }): ReactElement {
  const [said, setSaid] = useState<string | undefined>();
  const copy = async () => {
    const { origin, pathname, search } = window.location;
    try { await navigator.clipboard.writeText(`${origin}${pathname}${search}${href}`); setSaid("Link copied"); } catch { setSaid("Couldn't copy the link"); }
    setTimeout(() => setSaid(undefined), 1_500);
  };
  return (
    <>
      <button type="button" className="text-button subagent-copy-link" aria-label="Copy a link to this subagent" onClick={() => void copy()}>Copy link</button>
      <span className="muted subagent-copy-said" role="status">{said ?? ""}</span>
    </>
  );
}

function clock(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
