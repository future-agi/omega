// A turn's subagent chip: on a turn whose run started subagents, "4 subagents · 1 refused" (every session of the run's
// tree, its own spawns included; the refused part only when some were refused), in the Chat reply and in the Graph
// story's turn header. A child with a start and no end says so, live: "1 subagent · 1 still running", while the turn
// runs and after it ends, until the trace records its end (the chip reads the tree every 2 s meanwhile, until 30 minutes
// after that child's own start; a child past that does not count as running). A turn whose spawn
// tool calls did not run (they were refused, or not allowed for lack of a hook) says so: "2 subagents not started", or
// "3 subagents · 2 not started"; the ones a person rejected read as the chat's decided card does, "You rejected the
// spawn" (or "3 subagents · 1 rejected by you"), and so does the tooltip. A rejection by a person under the reply reads "You rejected the spawn: <reason>" and is not styled as a warning. Its tooltip names Alt+S and why some did not start. One click, or Enter, opens the
// Subagents drawer for that turn's run, which says why. Alt+S opens it for the turn shown (subagent-shortcut.ts). It
// reads the run's trace tree (calls/useRunTrace.ts) only where omega dev serves it (the `trace` capability), again when
// the turn's status changes and, while the turn runs, a moment after each read. A run with none, or a read that fails,
// shows no chip, unless a spawn of the run waits for a person: then the chip reads "1 subagent waiting for you" (or "2
// subagents waiting for you", and "3 subagents · 1 waiting for you" beside the other counts), and a click or Enter opens
// the Subagents panel at its "Waiting for you" section, the approval card focused. Once the turn is done, a child that still runs reads "Done · 1 subagent running". The chip shows its shortcut beside it at rest,
// as a quiet badge. The page loads this module as its own chunk (subagent-chip-loader.ts), which also serves the running
// count the ⋯ menus name on their Subagents item ("Subagents · 1 running", SubagentsRunningReader).

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { keysReach } from "../app/modal-stack.js";
import type { StudioChatMessage, StudioInterrupt, StudioSubagent } from "@omega/studio-protocol/client";
import type { OpenDrawer, RunDrawerControl } from "../app/run-drawer.js";
const SUBAGENTS_DRAWER = "subagents";
import { TRACE_FOLLOW_MS, useRunTrace } from "../calls/useRunTrace.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { isDecline } from "../interrupts/decline.js";
import { SUBAGENTS_SHORTCUT, isSubagentsShortcut } from "./subagent-keys.js";
import { SUBAGENT_SPAWN_TOOLS } from "./spawn-tools.js";
import { SpawnDecided } from "./spawn-decided.js";

/** A spawn's decided card (spawn-decided.tsx), from this chunk: Chat loads it with the chip (subagent-chip-loader.ts). */
export { SpawnDecided };
import { useSubagentFollow } from "./subagent-follow.js";
import { subagentRunningAt } from "./subagent-running.js";
import { WAITING_FOCUS, usePendingSpawnAsks } from "./subagent-pending-asks.js";
import { spawnAskNotStarted, spawnCallQueued, subagentNotStartedLine, subagentRefusalMessages, subagentRejectedAll, subagentSpawnCallsNotAllowed } from "./subagent-rows.js";
import { awaited, owner, ownerFirst } from "../run/reader-words.js";

export interface SubagentCounts {
  readonly total: number;
  readonly refused: number;
  /** The spawn tool calls that did not run (subagent-rows.ts `subagentSpawnCallsNotAllowed`). */
  readonly notStarted?: number;
  /** How many of those a person rejected (its `rejected`): they read "You rejected the spawn", "1 rejected by you". */
  readonly rejected?: number;
  /** Children with a start and no end: running, or still running when the turn ended (subagent-rows.ts `subagentStillRunning`). */
  readonly running?: number;
  /** The turn itself is done (it succeeded): children that still run read "Done · 1 subagent running". */
  readonly done?: boolean;
  /** The spawn calls that wait for a person: "1 subagent waiting for you". */
  readonly waiting?: number;
}

/**
 * Every session of the tree, its own spawns too, how many were refused and how many still run (each node's own fields
 * only). Given `at`, a child with no end after its turn counts as running only within its follow window.
 */
export function subagentCounts(nodes: readonly StudioSubagent[], at?: number): SubagentCounts {
  let total = 0;
  let refused = 0;
  let running = 0;
  const visit = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list as readonly unknown[]) {
      if (typeof item !== "object" || item === null) continue;
      total += 1;
      const status = Object.hasOwn(item, "status") ? (item as { readonly status: unknown }).status : undefined;
      const endedAt = Object.hasOwn(item, "endedAt") ? (item as { readonly endedAt: unknown }).endedAt : undefined;
      if (status === "refused") refused += 1;
      const startedAt = Object.hasOwn(item, "startedAt") ? (item as { readonly startedAt: unknown }).startedAt : undefined;
      if ((status === "running" || status === "interrupted") && endedAt == null
        && (at === undefined || subagentRunningAt({ status, endedAt, startedAt } as Parameters<typeof subagentRunningAt>[0], at))) running += 1;
      if (Object.hasOwn(item, "children")) visit((item as { readonly children: unknown }).children);
    }
  };
  visit(nodes);
  return { total, refused, running };
}

/**
 * "1 subagent", "3 subagents", "1 subagent · 1 still running", "4 subagents · 1 refused", "2 subagents not started",
 * "3 subagents · 2 not started", "1 subagent waiting for you", "3 subagents · 1 waiting for you"; on a turn that is done, "Done · 1 subagent running", "Done · 3 subagents · 1 running".
 * A spawn a person rejected reads as the chat's decided card does: "You rejected the spawn", "You rejected 2 spawns",
 * "2 subagents · 1 rejected by you".
 */
export function subagentChipWords(counts: SubagentCounts): string {
  const waiting = counts.waiting ?? 0;
  if (waiting === 0) return chipWordsOf(counts);
  if (counts.total === 0 && (counts.notStarted ?? 0) === 0) return `${waiting} ${waiting === 1 ? "subagent" : "subagents"} waiting for ${awaited()}`;
  return `${chipWordsOf(counts)} · ${waiting} waiting for ${awaited()}`;
}

/** The person's rejections among the spawn calls that did not run, at most all of them. */
function rejectedOf({ notStarted = 0, rejected = 0 }: SubagentCounts): number {
  return Math.max(0, Math.min(rejected, notStarted));
}

function chipWordsOf(counts: SubagentCounts): string {
  const { total, refused, running = 0, done = false } = counts;
  const rejected = rejectedOf(counts);
  const notStarted = (counts.notStarted ?? 0) - rejected;
  const byYou = rejected === 0 ? [] : [`${rejected} rejected by ${owner()}`];
  if (total === 0 && notStarted === 0 && rejected > 0) return rejected === 1 ? `${ownerFirst()} rejected the spawn` : `${ownerFirst()} rejected ${rejected} spawns`;
  if (total === 0 && notStarted > 0) return [`${notStarted} ${notStarted === 1 ? "subagent" : "subagents"} not started`, ...byYou].join(" · ");
  const count = `${total} ${total === 1 ? "subagent" : "subagents"}`;
  const rest = [...(refused === 0 ? [] : [`${refused} refused`]), ...(notStarted === 0 ? [] : [`${notStarted} not started`]), ...byYou];
  if (done && running > 0) {
    return ["Done", ...(running === total ? [`${count} running`] : [count, `${running} running`]), ...rest].join(" · ");
  }
  return [count, ...(running === 0 ? [] : [`${running} still running`]), ...rest].join(" · ");
}

/** How many characters of the reasons the tooltip keeps. */
const TITLE_REASON_CHARS = 200;

/** The shortcut as the keyboard labels it: Option+S on a Mac, Alt+S elsewhere. */
export function subagentsShortcutLabel(platform: string | undefined): string {
  return platform !== undefined && /mac|iphone|ipad/i.test(platform) ? "Option+S" : SUBAGENTS_SHORTCUT;
}

/**
 * The chip's tooltip: what it opens, its shortcut, the refusals' messages, and why spawn calls were not allowed
 * ("Not started: …"), each once. Where a person rejected every such call it agrees with the chip: "Show the spawn you
 * rejected", and their reasons as "Rejected by you: …".
 */
export function subagentChipTitle(counts: SubagentCounts, refusals: readonly string[], notAllowed: readonly string[] = [], shortcut = SUBAGENTS_SHORTCUT): string {
  const notStarted = counts.notStarted ?? 0;
  const byYou = notStarted > 0 && rejectedOf(counts) === notStarted;
  const opens = byYou && counts.total === 0 ? `Show the ${notStarted === 1 ? "spawn" : "spawns"} ${owner()} rejected`
    : notStarted > 0 && counts.total === 0 ? "Show why this turn's subagents did not start" : "Show this turn's subagents";
  const once = (list: readonly string[]) => [...new Set(list.map((item) => item.trim()).filter((item) => item !== ""))].join(" ");
  const refused = once(refusals);
  const blocked = once(notAllowed);
  const why = [refused, blocked === "" ? "" : `${byYou ? `Rejected by ${owner()}` : "Not started"}: ${blocked}`].filter((part) => part !== "").join(" ");
  const shown = why.length > TITLE_REASON_CHARS ? `${why.slice(0, TITLE_REASON_CHARS).trimEnd()}…` : why;
  return `${opens} (${shortcut})${shown === "" ? "" : `. ${shown}`}`;
}

/** Alt+S in Chat (subagent-shortcut.ts), kept here for the chip's readers. */
export { useSubagentsShortcut } from "./subagent-shortcut.js";

const LIVE = new Set(["starting", "queued", "running", "waiting"]);

export interface SubagentChipProps {
  /** The turn's run. */
  readonly runId: string;
  /** The turn's status: the tree is read again when it changes, and followed while the turn runs. */
  readonly status?: string | undefined;
  /** Opens the Subagents drawer for the run, at a subagent's row when `focus` names one. */
  readonly onOpen: (runId: string, focus?: string) => void;
  /**
   * Under a Chat reply: a turn with a spawn that did not start adds one plain line after the chip, "Subagent not
   * started: <reason>", and a link that opens the panel at that row.
   */
  readonly reasonLine?: boolean;
}

export function SubagentChip(props: SubagentChipProps): ReactElement | null {
  const { connection } = useConnection();
  const capabilities = connection.info?.capabilities ?? [];
  return capabilities.includes("trace") ? <SubagentChipRead {...props} /> : null;
}

/** The chip and its shortcut as one unit: a wrapping row moves both, and a long chip shortens before the hint wraps alone. */
const GROUP = { display: "inline-flex", alignItems: "center", minWidth: 0, maxWidth: "100%" } as const;

/** The shortcut beside the chip at rest, quiet and small, styled here so the page's first load carries none of it. */
const KEY = {
  alignSelf: "center", flexShrink: 0, whiteSpace: "nowrap", marginInlineStart: 4, padding: "0 4px", font: "inherit", fontSize: 11, lineHeight: "16px",
  color: "var(--text-3, var(--text-2))", border: "1px solid var(--border)", borderRadius: "var(--radius)", background: "transparent"
} as const;

function SubagentChipRead({ runId, status, onOpen, reasonLine = false }: SubagentChipProps): ReactElement | null {
  const trace = useRunTrace(runId, undefined);
  const { reload } = trace;
  const lastStatus = useRef(status);
  useEffect(() => {
    if (lastStatus.current === status) return;
    lastStatus.current = status;
    reload();
  }, [status, reload]);
  const live = status !== undefined && LIVE.has(status);
  const subagents = trace.state === "ready" && Object.hasOwn(trace.tree, "subagents") ? trace.tree.subagents ?? [] : [];
  const nodes = trace.state === "ready" && Object.hasOwn(trace.tree, "nodes") && Array.isArray(trace.tree.nodes) ? trace.tree.nodes : [];
  // While the turn runs, and after it ends while a child runs, until its end is recorded (subagent-follow.ts).
  const follow = useSubagentFollow(trace, live);
  const counts = subagentCounts(subagents, follow.now);
  const waiting = usePendingSpawnAsks(runId, undefined).length;
  // A spawn that waits shows the chip even before the trace is read, or when it could not be.
  if (trace.state !== "ready" && waiting === 0) return null;
  const notAllowed = subagentSpawnCallsNotAllowed(nodes);
  const all = { ...counts, notStarted: notAllowed.count, rejected: notAllowed.rejected ?? 0, done: status === "succeeded", waiting };
  if (all.total === 0 && all.notStarted === 0 && waiting === 0) return null;
  const running = (all.running ?? 0) > 0;
  const line = reasonLine ? subagentNotStartedLine(subagents, nodes) : undefined;
  // The link leads to the row the line names; a spawn call that did not run has a row only in a panel with no sessions.
  const linked = line !== undefined && (line.focus !== undefined || subagents.length === 0);
  const shortcut = subagentsShortcutLabel(typeof navigator === "undefined" ? undefined : navigator.platform);
  const button = (
    <button type="button" className="subagent-chip" data-testid="subagent-chip" data-refused={all.refused > 0} data-not-started={all.notStarted > 0 && !subagentRejectedAll(notAllowed)}
      data-running={running} data-waiting={waiting > 0} aria-haspopup="dialog" aria-keyshortcuts={SUBAGENTS_SHORTCUT}
      data-done={all.done && running} title={subagentChipTitle(all, subagentRefusalMessages(subagents), notAllowed.reasons, shortcut)}
      onClick={() => onOpen(runId, waiting > 0 ? WAITING_FOCUS : undefined)}>{subagentChipWords(all)}</button>
  );
  // The shortcut, written beside the chip at rest; the chip itself names it (aria-keyshortcuts).
  const chip = (
    <span data-testid="subagent-chip-group" style={GROUP}>
      {button}
      <kbd className="subagent-chip-key" data-testid="subagent-chip-key" aria-hidden="true" style={KEY}>{shortcut}</kbd>
    </span>
  );
  if (line === undefined) return chip;
  return (
    <>
      {chip}
      <p className="subagent-not-started" data-testid="subagent-not-started">
        <span data-testid="subagent-not-started-reason">{line.text}</span>{" "}
        {linked && <button type="button" className="link-button" data-testid="subagent-not-started-open" aria-haspopup="dialog"
          onClick={() => onOpen(runId, line.focus)}>Show in Subagents</button>}
      </p>
    </>
  );
}

export interface SubagentsRunningReaderProps {
  /** The runs whose trees are read (a conversation's latest turns, or the one turn shown). */
  readonly runIds: readonly string[];
  /**
   * Each run's turn status where the page knows it: a run's tree is read again when its status changes, and followed while
   * the turn runs, so a child that starts during the turn is counted.
   */
  readonly statuses?: Readonly<Record<string, string | undefined>> | undefined;
  /** Reports how many subagents run across the runs, each time that count changes. */
  readonly onCount: (running: number) => void;
}

/**
 * Reads each run's trace tree, followed while a child runs (subagent-follow.ts), and reports how many subagents run, for
 * the ⋯ menus' "Subagents · 1 running". It renders nothing, and reads nothing where omega dev does not serve the trace.
 */
export function SubagentsRunningReader({ runIds, statuses, onCount }: SubagentsRunningReaderProps): ReactElement | null {
  const { connection } = useConnection();
  const [counts, setCounts] = useState<Readonly<Record<string, number>>>({});
  const report = useCallback((runId: string, running: number) => setCounts((current) => (current[runId] === running ? current : { ...current, [runId]: running })), []);
  const total = runIds.reduce((sum, runId) => sum + (counts[runId] ?? 0), 0);
  useEffect(() => { onCount(total); }, [total, onCount]);
  if (!(connection.info?.capabilities ?? []).includes("trace")) return null;
  return <>{runIds.map((runId) => <RunningOfRun key={runId} runId={runId} status={statuses?.[runId]} report={report} />)}</>;
}

function RunningOfRun({ runId, status, report }: {
  readonly runId: string; readonly status: string | undefined; readonly report: (runId: string, running: number) => void
}): null {
  const trace = useRunTrace(runId, undefined);
  const { reload } = trace;
  const lastStatus = useRef(status);
  useEffect(() => {
    if (lastStatus.current === status) return;
    lastStatus.current = status;
    reload();
  }, [status, reload]);
  const follow = useSubagentFollow(trace, status !== undefined && LIVE.has(status));
  const running = trace.state === "ready" ? subagentCounts(trace.tree.subagents ?? [], follow.now).running ?? 0 : 0;
  useEffect(() => { report(runId, running); }, [runId, running, report]);
  return null;
}

/** The conversation's panel's drawer id (subagents-menu.ts CONVERSATION_SUBAGENTS_DRAWER), not imported: that module is the page's own load. */
const CONVERSATION_SUBAGENTS_DRAWER = "conversation-subagents";
/** The waiting card in the open Subagents panel. */
const WAITING_CARD = '[data-testid="subagents-drawer"] [data-testid="decision"]';

/** How long Chat says there are no subagents after Alt+S found nothing to open. */
export const SUBAGENTS_NONE_MS = 3_000;

export interface ChatSubagentsProps {
  /** Chat's drawers: a turn's Subagents panel open among them follows a newer turn's spawn. */
  readonly drawers: RunDrawerControl;
  /** The turn Chat shows. */
  readonly shown: string | undefined;
  readonly messages: readonly StudioChatMessage[];
  /** The ask Chat shows (a newer turn's spawn waiting for a person). */
  readonly ask: StudioInterrupt | undefined;
  readonly statuses: Readonly<Record<string, string | undefined>>;
  /** What Alt+S opens in Chat (subagent-shortcut.ts); with nothing to open, Chat takes the key and says so for 3 s. */
  readonly open: (() => void) | undefined;
}

/**
 * Chat's part of the subagents that waits for the chunk. A turn's panel (its chip) follows a newer turn shown since it
 * opened, once that turn starts a spawn (a running subagent, or its spawn's ask): what opened the panel keeps its place,
 * and focus outside the drawer (the message box) stays there while the panel shows the run, until a click, Tab, another
 * drawer, or 10 s; a modal panel (under 1200 px) keeps its own focus. Alt+S with nothing to open is taken, and the
 * status "No subagents in this conversation" shows for 3 s from each press; with the conversation's panel open, Alt+S
 * puts focus on its waiting card. A closed panel whose opener left the page gives focus to the reply's chip or the box.
 */
export function ChatSubagents({ drawers, shown, messages, ask, statuses, open: opens }: ChatSubagentsProps): ReactElement {
  const latest = useRef(drawers);
  latest.current = drawers;
  const panel = drawers.open?.id === SUBAGENTS_DRAWER ? drawers.open : undefined;
  const openedOver = useRef({ panel, shown });
  if (openedOver.current.panel !== panel) openedOver.current = { panel, shown };
  const turnOf = (run: string | undefined) => messages.findIndex((message) => message.role === "agent" && message.runId === run);
  const newer = panel?.runId !== undefined && shown !== openedOver.current.shown && turnOf(shown) > turnOf(panel.runId) ? shown : undefined;
  const spawnAsked = ask?.kind === "tool" && ask.tool != null && SUBAGENT_SPAWN_TOOLS.has(ask.tool.toolName);
  // The drawer the follow showed, and the hold on focus that lasts while it is the one open.
  const pointed = useRef<OpenDrawer | undefined>(undefined);
  const held = useRef<(() => void) | undefined>(undefined);
  const follow = useCallback((about: string) => {
    const { open, repoint } = latest.current;
    if (open === undefined || open.runId === about || repoint === undefined) return;
    const kept = document.activeElement;
    held.current?.();
    held.current = kept instanceof HTMLElement && kept !== document.body && kept.closest(".drawer") === null ? holdFocus(kept) : undefined;
    pointed.current = { ...open, runId: about, focus: undefined };
    repoint(pointed.current);
  }, []);
  // Another drawer asked for (or this one closed) ends the hold before that drawer moves focus.
  useLayoutEffect(() => { if (drawers.open !== pointed.current) held.current?.(); }, [drawers.open]);
  useEffect(() => () => held.current?.(), []);
  useEffect(() => { if (newer !== undefined && spawnAsked) follow(newer); }, [newer, spawnAsked, follow]);
  const nothing = useRef(opens === undefined);
  nothing.current = opens === undefined;
  // A closed drawer whose opener left the page (the reply's chip shown again as its spawn was decided): focus that fell
  // to the page's body goes to that run's chip, else the message box.
  const shownNow = useRef(shown);
  shownNow.current = shown;
  const was = useRef(drawers.open);
  useEffect(() => {
    const before = was.current;
    was.current = drawers.open;
    if (before === undefined || drawers.open !== undefined) return;
    const timer = window.setTimeout(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body) return;
      const run = before.runId ?? shownNow.current;
      const chip = run === undefined ? null
        : document.querySelector<HTMLElement>(`[data-testid="chat-message"][data-run-id="${run.replace(/["\\]/g, "\\$&")}"] [data-testid="subagent-chip"]`);
      (chip ?? document.querySelector<HTMLElement>('[data-testid="chat-input"]'))?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [drawers.open]);
  const [presses, setPresses] = useState(0);
  const [saying, setSaying] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isSubagentsShortcut(event) || !keysReach(document.querySelector(WAITING_CARD))) return;
      // The conversation's panel already open: Alt+S puts focus on its waiting card, as the chip does (after Chat's own
      // handler has kept what had focus, to give back on close).
      if (!nothing.current) {
        if (latest.current.open?.id === CONVERSATION_SUBAGENTS_DRAWER) window.setTimeout(() => document.querySelector<HTMLElement>(WAITING_CARD)?.focus(), 0);
        return;
      }
      if (event.defaultPrevented) return;
      event.preventDefault();
      setPresses((count) => count + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (presses === 0) return;
    setSaying(true);
    const timer = setTimeout(() => setSaying(false), SUBAGENTS_NONE_MS);
    return () => clearTimeout(timer);
  }, [presses]);
  return (
    <>
      {saying && <span className="muted" role="status" data-testid="subagents-none-status">No subagents in this conversation</span>}
      {newer !== undefined && <SubagentsRunningReader runIds={[newer]} statuses={statuses} onCount={(running) => { if (running > 0) follow(newer); }} />}
    </>
  );
}

/** Keeps focus on `element` while a drawer outside a modal takes it, until a click, Tab or 10 s; returns what ends the hold. */
function holdFocus(element: HTMLElement): () => void {
  const back = (event: FocusEvent) => {
    const into = event.target instanceof Element ? event.target : null;
    if (into?.closest(".drawer") != null && into.closest('[aria-modal="true"]') === null && element.isConnected) element.focus({ preventScroll: true });
  };
  const key = (event: KeyboardEvent) => { if (event.key === "Tab") stop(); };
  const timer = setTimeout(stop, 10_000);
  function stop(): void {
    clearTimeout(timer);
    document.removeEventListener("focusin", back, true);
    window.removeEventListener("pointerdown", stop, true);
    window.removeEventListener("keydown", key, true);
  }
  document.addEventListener("focusin", back, true);
  window.addEventListener("pointerdown", stop, true);
  window.addEventListener("keydown", key, true);
  return stop;
}

export interface SubagentSpawnAskProps {
  /** The run that asks, and the ask (its interrupt id). */
  readonly runId: string;
  readonly interruptId: string;
  /** The spawn tool the ask is for, and the model's id for its call. */
  readonly toolName: string;
  readonly callId: string;
  /** The approval card, shown while the call waits. */
  readonly card: ReactElement;
}

/**
 * Chat's ask for a spawn (chat/ChatAsk.tsx): the card while it waits; once the run's trace records the ask's own wait as
 * rejected or withdrawn, the card folds instead of staying pending until the change stream catches up: a person's
 * rejection to "You rejected <tool>" over "<tool> not started: <reason>", a withdrawn ask to "<tool> not started". While the card waits, the trace is read again a moment after each read; not where omega dev does
 * not serve the trace, and not again after a read failed.
 */
export function SubagentSpawnAsk(props: SubagentSpawnAskProps): ReactElement {
  const { connection } = useConnection();
  const capabilities = connection.info?.capabilities ?? [];
  return capabilities.includes("trace") ? <SpawnAskRead {...props} /> : props.card;
}

function SpawnAskRead({ runId, interruptId, toolName, callId, card }: SubagentSpawnAskProps): ReactElement {
  const trace = useRunTrace(runId, undefined);
  const nodes = trace.state === "ready" && Object.hasOwn(trace.tree, "nodes") && Array.isArray(trace.tree.nodes) ? trace.tree.nodes : [];
  const reason = spawnAskNotStarted(nodes, interruptId, callId);
  const { reload } = trace;
  useEffect(() => {
    if (reason !== undefined || trace.state !== "ready") return;
    const timer = window.setTimeout(reload, TRACE_FOLLOW_MS * 2);
    return () => window.clearTimeout(timer);
  }, [reason, trace, reload]);
  if (reason === undefined) {
    return (
      <div className="spawn-ask" style={{ display: "contents" }}>
        {card}
        {spawnCallQueued(nodes, callId) && <p className="spawn-queued-hint" data-testid="spawn-queued-hint" style={{ margin: "4px 0 0", fontSize: 12, color: "var(--text-2)" }}>
          Another spawn call from this turn is queued behind this one.</p>}
      </div>
    );
  }
  const rejected = nodes.some((node) => node.kind === "wait" && node.id === `wait:${interruptId}` && isDecline(node.decision) && !node.withdrawn);
  return <SpawnDecided toolName={toolName} rejected={rejected} reason={reason} />;
}
