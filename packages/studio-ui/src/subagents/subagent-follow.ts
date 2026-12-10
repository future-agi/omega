// Following a turn's subagents (the chip and the panel): one concern. While the turn runs, or while a child has a start
// and no end, the tree is read every SUBAGENT_FOLLOW_MS. A child is followed only until SUBAGENT_FOLLOW_FOR_MS after its own
// recorded start (subagent-running.ts): a child whose process died records no end, and one with no start is not followed
// after its turn. A hidden tab reads nothing and reads once when it shows again. While it follows, the panel ticks a live
// time for such a child (the clock useSubagentFollow returns). A spawn approved while the panel is open
// (useStartingFollow) reads the tree at once and every SPAWN_STARTING_READ_MS until its child is in it; a rejected one
// until the tree counts the call as not allowed.

import { useEffect, useMemo, useState } from "react";
import type { StartingSpawn } from "./subagent-pending.js";
import type { ReloadableTrace } from "../calls/useRunTrace.js";
import { SUBAGENT_FOLLOW_FOR_MS, SUBAGENT_FOLLOW_MS, subagentsRunningAt } from "./subagent-running.js";

export { SUBAGENT_FOLLOW_FOR_MS, SUBAGENT_FOLLOW_MS };

/** How often a live time ticks. */
export const SUBAGENT_CLOCK_MS = 1_000;

export interface SubagentFollow {
  /** Whether the tree is read again. */
  readonly following: boolean;
  /** The time the rows read against: ticks every SUBAGENT_CLOCK_MS while a child runs. */
  readonly now: number;
  /** When the tree on show was read. */
  readonly readAt: number;
}

/**
 * Reads the tree again every SUBAGENT_FOLLOW_MS while the turn runs (`turnLive`) or a child runs within its follow window.
 */
export function useSubagentFollow(trace: ReloadableTrace, turnLive: boolean): SubagentFollow {
  const tree = trace.state === "ready" ? trace.tree.subagents ?? [] : [];
  // `trace` is a new object for each read.
  const readAt = useMemo(() => Date.now(), [trace]);
  const [clock, setClock] = useState(() => Date.now());
  const now = Math.max(clock, readAt);
  const running = subagentsRunningAt(tree, now) > 0;
  const following = turnLive || running;
  const { reload } = trace;
  const loading = trace.state === "loading";
  useEffect(() => {
    if (!following || loading) return;
    // A hidden tab waits: the tab showing again reads (below).
    const timer = window.setTimeout(() => { if (typeof document === "undefined" || !document.hidden) reload(); }, SUBAGENT_FOLLOW_MS);
    return () => window.clearTimeout(timer);
  }, [following, loading, trace, reload]);
  useEffect(() => {
    if (!following || typeof document === "undefined") return;
    const shown = () => { if (!document.hidden) reload(); };
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, [following, reload]);
  useEffect(() => {
    if (!running) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), SUBAGENT_CLOCK_MS);
    return () => window.clearInterval(timer);
  }, [running]);
  return { following, now, readAt };
}

/** How often the tree is read while an approved spawn's child is not in it yet. */
export const SPAWN_STARTING_READ_MS = 500;
/** How long an approved spawn reads as starting while its child is not in the tree. */
export const SPAWN_STARTING_FOR_MS = 60_000;
/** How long the tree is read for a rejected spawn while it does not count the call as not allowed. */
export const SPAWN_REJECTED_FOR_MS = 10_000;

/** The tree as read for an approved spawn: the ids of its rows (any depth) and its count of spawn calls not allowed. */
export interface StartingRead {
  readonly ready: boolean;
  readonly ids: readonly string[];
  readonly refused: number;
}

interface StartingBase {
  readonly rows: ReadonlySet<string>;
  readonly refused: number;
}

/**
 * Follows spawns approved while the panel is open (`starting`, subagent-pending.tsx useStartingSpawns): the tree is read
 * at once and every SPAWN_STARTING_READ_MS until a row that was not there at the decision shows (its child, or its
 * refusal), a call is not allowed, or SPAWN_STARTING_FOR_MS pass; `settle` is then told, with the new row's id. Returns
 * the spawns still starting.
 */
export function useStartingFollow(reload: () => void, read: StartingRead, starting: readonly StartingSpawn[],
  settle: (id: string, childId: string | undefined) => void): readonly StartingSpawn[] {
  const [bases, setBases] = useState<Readonly<Record<string, StartingBase>>>({});
  const fresh = starting.filter((spawn) => !Object.hasOwn(bases, spawn.id));
  // What the tree held when each spawn was approved: a row past these is its child.
  if (fresh.length > 0) {
    const base: StartingBase = { rows: new Set(read.ready ? read.ids : []), refused: read.ready ? read.refused : 0 };
    setBases((current) => ({ ...current, ...Object.fromEntries(fresh.filter((spawn) => !Object.hasOwn(current, spawn.id)).map((spawn) => [spawn.id, base])) }));
  }
  const at = new Date().getTime();
  const claimed = new Set<string>();
  const settled = new Map<string, string | undefined>();
  for (const spawn of starting) {
    const base = bases[spawn.id];
    if (base === undefined || !read.ready) continue;
    // A rejected spawn starts no child: it settles once the tree counts it as not allowed.
    if (spawn.rejected === true) {
      if (read.refused > base.refused || at - spawn.since > SPAWN_REJECTED_FOR_MS) settled.set(spawn.id, undefined);
      continue;
    }
    const child = read.ids.find((id) => !base.rows.has(id) && !claimed.has(id));
    if (child !== undefined) { claimed.add(child); settled.set(spawn.id, child); }
    else if (read.refused > base.refused || at - spawn.since > SPAWN_STARTING_FOR_MS) settled.set(spawn.id, undefined);
  }
  const still = starting.filter((spawn) => !settled.has(spawn.id));
  const key = starting.map((spawn) => spawn.id).join("\n");
  // A spawn approved: the tree is read at once.
  useEffect(() => { if (key !== "") reload(); }, [key, reload]);
  const following = still.length > 0;
  useEffect(() => {
    if (!following) return;
    const timer = window.setInterval(() => { if (typeof document === "undefined" || !document.hidden) reload(); }, SPAWN_STARTING_READ_MS);
    return () => window.clearInterval(timer);
  }, [following, reload]);
  const done = [...settled].map(([id, child]) => `${id}=${child ?? ""}`).join("\n");
  useEffect(() => {
    for (const [id, child] of settled) settle(id, child);
    // `done` names what settled.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, settle]);
  return still;
}
