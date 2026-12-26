// The spawn calls of a run (or of every turn of a thread) that wait for a person, listed in the Subagents modal under
// "Waiting for you": one concern. Reads the same waiting list as Chat's ask (changes/ProjectProvider.tsx) and shows each
// pending spawn tool call (subagents/spawn-tools.ts) as the decision card Chat uses (interrupts/DecisionCard.tsx), with
// the task from the call's arguments above it when they carry one. Approve and Reject decide through the card's own
// hook (interrupts/useDecide.ts), so a rejection asks for a reason first. With `focusCard`, focus lands on the first card when the panel opens at it. A call decided here, or by the change stream,
// leaves the list; nothing renders while none waits. The modal mounts it; it is loaded with the modal, not the page, and
// so are its styles (STYLES).
// The card calls the agent as Chat does (its entry's label, else its id in words: "Lead"). A call that leaves the list
// approved, here or elsewhere (Chat's card), reads "Starting subagent…" (useStartingSpawns, SpawnStartingRows) until
// the tree has its child; focus moves to that row as the card goes.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { useWaiting } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { DecisionCard } from "../interrupts/DecisionCard.js";
import { isDecline } from "../interrupts/decline.js";
import { agentName, lastEntryRead, lookUpEntryLabel } from "../story/agent-name.js";
import { usePendingSpawnAsks } from "./subagent-pending-asks.js";
import { waitingWords } from "../run/reader-words.js";

export interface SubagentPendingProps {
  /** The run whose spawn calls are listed; when absent, every run of `threadId`. */
  readonly runId?: string | undefined;
  readonly threadId?: string | undefined;
  /** Moves focus to the first waiting card, and scrolls it into view, once a call waits (the chip's "waiting for you"). */
  readonly focusCard?: boolean | undefined;
}

export { usePendingSpawnAsks };

/** The task a spawn call carries in its arguments (the interrupt's input), when it is a non-empty string. */
export function spawnTask(ask: StudioInterrupt): string | undefined {
  const sources: unknown[] = [ask.input];
  for (const source of sources) {
    if (typeof source !== "object" || source === null || !Object.hasOwn(source, "task")) continue;
    const task = (source as { task?: unknown }).task;
    if (typeof task === "string" && task.trim() !== "") return task.trim();
  }
  return undefined;
}

/** A spawn call approved while the panel is open, its child not yet in the tree. */
export interface StartingSpawn {
  /** The interrupt's id. */
  readonly id: string;
  readonly runId: string;
  readonly task: string | undefined;
  /** When it left the waiting list (ms). */
  readonly since: number;
  /** Rejected: no child starts; the tree is read until it counts the call as not allowed (no starting row). */
  readonly rejected?: true;
}

/**
 * The spawn calls of `runId` (else of every run of `threadId`) that left the waiting list approved, here or elsewhere,
 * while the panel is open; `settle` drops one once the tree has its child (subagent-follow.ts useStartingFollow). A
 * rejected call is one too (`rejected`), dropped once the tree counts it as not allowed; a withdrawn call is not one.
 */
export function useStartingSpawns(runId: string | undefined, threadId: string | undefined):
  { readonly starting: readonly StartingSpawn[]; readonly settle: (id: string) => void } {
  const asks = usePendingSpawnAsks(runId, threadId);
  const { known } = useWaiting();
  const [held, setHeld] = useState<readonly StudioInterrupt[]>(asks);
  const [starting, setStarting] = useState<readonly StartingSpawn[]>([]);
  if (asks.map((ask) => ask.id).join("\n") !== held.map((ask) => ask.id).join("\n")) {
    setHeld(asks);
    const since = new Date().getTime();
    const decision = (ask: StudioInterrupt) => known[ask.id]?.resolution?.decision;
    const decided = held.filter((ask) => !asks.some((item) => item.id === ask.id) && (decision(ask) === "approve" || isDecline(decision(ask))));
    if (decided.length > 0) {
      setStarting((current) => [...current, ...decided.filter((ask) => !current.some((spawn) => spawn.id === ask.id))
        .map((ask): StartingSpawn => ({ id: ask.id, runId: ask.runId, task: spawnTask(ask), since, ...(isDecline(decision(ask)) ? { rejected: true as const } : {}) }))]);
    }
  }
  const settle = useCallback((id: string) => setStarting((current) => current.filter((spawn) => spawn.id !== id)), []);
  return { starting, settle };
}

/**
 * The list's styles, here so the page's first load carries none of them: the decision cards stacked, each under its
 * task, and the starting rows, whose focus ring is the page's own (:focus-visible), 1 px off the row.
 */
const STYLES = {
  pending: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 12, minWidth: 0 },
  title: { margin: 0, fontSize: 14, fontWeight: 600 },
  list: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 12 },
  ask: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 },
  task: { margin: 0, fontSize: 13, color: "var(--text-2)", overflowWrap: "anywhere", maxHeight: "6.5em", overflow: "auto" },
  starting: { display: "flex", flexDirection: "column", gap: 6, marginBottom: 12, minWidth: 0 },
  startingRow: { display: "flex", flexDirection: "column", gap: 2, padding: "6px 8px", borderRadius: 6, minWidth: 0, outlineOffset: 1 },
  startingWords: { fontSize: 13, fontWeight: 600 },
  startingTask: { fontSize: 13, color: "var(--text-2)", overflowWrap: "anywhere" }
} as const;

/**
 * "Starting subagent…", one row per approved spawn whose child is not in the tree yet (a rejected one shows none). As the first shows, focus that
 * fell with the card it replaces (to the page's body) moves to it.
 */
export function SpawnStartingRows({ starting: followed }: { readonly starting: readonly StartingSpawn[] }): ReactElement | null {
  const starting = followed.filter((spawn) => spawn.rejected !== true);
  const first = useRef<HTMLDivElement>(null);
  const count = starting.length;
  useLayoutEffect(() => {
    if (count === 0) return;
    const active = document.activeElement;
    if (active === null || active === document.body) first.current?.focus();
  }, [count]);
  if (count === 0) return null;
  return (
    <div className="subagents-starting-list" style={STYLES.starting}>
      {starting.map((spawn, index) => (
        <div key={spawn.id} ref={index === 0 ? first : undefined} className="subagents-starting" data-testid="subagents-starting" data-interrupt-id={spawn.id}
          role="status" tabIndex={-1} style={STYLES.startingRow}>
          <span className="subagents-starting-words" style={STYLES.startingWords}>Starting subagent…</span>
          {spawn.task !== undefined && <span className="subagents-starting-task" style={STYLES.startingTask}>{spawn.task}</span>}
        </div>
      ))}
    </div>
  );
}

export function SubagentPending({ runId, threadId, focusCard = false }: SubagentPendingProps): ReactElement | null {
  const asks = usePendingSpawnAsks(runId, threadId);
  const { connection, epoch } = useConnection();
  // Chat's card calls the agent by its entry's label (chat/ChatScreen.tsx); this copy does too.
  const named = (entryId: string | null | undefined): string => entryId == null || entryId === "" ? "The agent"
    : lookUpEntryLabel(connection, epoch, entryId, lastEntryRead(connection, epoch, entryId)) ?? agentName(entryId, undefined);
  const section = useRef<HTMLElement>(null);
  const focused = useRef(false);
  const waits = asks.length > 0;
  useEffect(() => {
    if (!focusCard || !waits || focused.current) return;
    const card = section.current?.querySelector<HTMLElement>('[data-testid="decision"]');
    if (card === null || card === undefined) return;
    focused.current = true;
    card.focus();
    card.scrollIntoView?.({ block: "nearest" });
  });
  if (asks.length === 0) return null;
  return (
    <section ref={section} className="subagents-pending" style={STYLES.pending} data-testid="subagents-pending" aria-label={waitingWords()}>
      <h3 className="subagents-pending-title" style={STYLES.title}>{waitingWords()}</h3>
      <ul className="subagents-pending-list" style={STYLES.list}>
        {asks.map((ask) => {
          const task = spawnTask(ask);
          const asker = named(ask.entryId);
          return (
            <li key={ask.id} className="subagents-pending-ask" style={STYLES.ask} data-testid="subagents-pending-ask" data-interrupt-id={ask.id}>
              {task !== undefined && <p className="subagents-pending-task" style={STYLES.task} data-testid="subagents-pending-task">{task}</p>}
              <DecisionCard interrupt={ask} asker={asker} view={undefined} title={() => asker}
                onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
