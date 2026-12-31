// A list of runs that stays open: one concern. The project change stream (changes/ProjectProvider.tsx) tells each run's status, so a
// listed run says how it stands at once. A run that is new to the list, or that came into or left the status the list is filtered by,
// is placed by the server: the stream does not say a run's time, model or project, so the list is read again, quietly and as one
// read for however many changes there were, no faster than the server answers. New runs come to the top while the person is there; one who
// has scrolled down, or has a row's menu or question open, is told how many there are, and nothing moves under their pointer.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  StudioChangeRun,
  StudioRunListItem,
  StudioRunListPage,
} from "@omega/studio-protocol/client";
import { useProject } from "../changes/ProjectProvider.js";

/** At least so long between two looks at the list, and at least so many times what the last one took: a long list can be slow. */
const LOOK_MS = 2_000,
  LOOK_SHARE = 4;
/** After a look that failed. The list as it stands is still right for the runs it holds. */
const AGAIN_MS = 30_000;
/** How often "2 min ago" is said anew. */
const CLOCK_MS = 30_000;

type Told = ReadonlyMap<string, string>;
const statuses = (runs: Readonly<Record<string, StudioChangeRun>>): Told =>
  new Map(Object.values(runs).map((run) => [run.id, run.status]));

/** The rows, each with the status the change stream has told of it since it was read. */
export function withToldStatus(
  rows: readonly StudioRunListItem[],
  runs: Readonly<Record<string, StudioChangeRun>>,
): readonly StudioRunListItem[] {
  let changed = false;
  const now = rows.map((row) => {
    const told = Object.hasOwn(runs, row.id) ? runs[row.id]! : undefined;
    if (told === undefined || told.status === row.status || told.updatedAt < row.updatedAt)
      return row;
    changed = true;
    return { ...row, status: told.status, updatedAt: told.updatedAt };
  });
  return changed ? now : rows;
}

export interface FollowedRuns {
  readonly rows: readonly StudioRunListItem[];
  /** The new runs that wait to be shown, newest first; empty when the list holds them all. */
  readonly news: readonly StudioRunListItem[];
  readonly showNews: () => void;
  /**
   * The person changes the list themself: a look that is on its way, or waits to be shown, is of the one before. `whole`: it is
   * read anew from its first run, with all that is known now; else what was new is looked for again.
   */
  readonly changed: (whole: boolean) => void;
}

export function useFollowedRuns(list: {
  readonly listed: readonly StudioRunListItem[];
  /** The list can be read, and no read a person asked for is on its way. */
  readonly idle: boolean;
  /** The list is filtered by status: a run that changes comes into it or leaves it. */
  readonly byStatus: boolean;
  /** The list holds every run of the project. */
  readonly whole: boolean;
  /** A row's menu or question is open, or its run is being deleted: no row may move. */
  readonly held: boolean;
  /** The person is at the top of the list, where new runs come in. */
  readonly atTop: () => boolean;
  readonly look: () => Promise<StudioRunListPage>;
  readonly show: (page: StudioRunListPage) => void;
}): FollowedRuns {
  const { listed, idle, byStatus, whole } = list;
  const { project, ready, removedRuns } = useProject();
  const now = useRef(list);
  now.current = list;
  const runs = useRef(project.runs);
  runs.current = project.runs;
  /** The runs and their statuses when the list was read last; undefined until the stream has told of them. */
  const told = useRef<Told>();
  /** The list as it was read last, until it can be shown. */
  const [waiting, setWaiting] = useState<StudioRunListPage>();
  const next = useRef({ looking: false, at: 0, number: 0 });
  const [looked, setLooked] = useState(0);
  const shown = useShown();

  const changed = useCallback((whole: boolean) => {
    next.current.number += 1;
    if (whole)
      told.current = Object.keys(runs.current).length === 0 ? undefined : statuses(runs.current);
    setWaiting(undefined);
  }, []);
  const show = useCallback((page: StudioRunListPage) => {
    setWaiting(undefined);
    now.current.show(page);
  }, []);

  useEffect(() => {
    if (!ready || !idle || !shown || next.current.looking) return;
    // The stream told of the runs only after the list was read: one that began in between is missing in a list that holds them all.
    told.current ??= whole
      ? new Map(listed.map((run) => [run.id, run.status]))
      : statuses(project.runs);
    const before = told.current;
    const moved =
      Object.values(project.runs).some((run) =>
        byStatus ? before.get(run.id) !== run.status : !before.has(run.id),
      ) || listed.some((run) => removedRuns.has(run.id));
    if (!moved) return;
    const look = async () => {
      const { number } = next.current,
        at = Date.now(),
        since = statuses(runs.current);
      next.current.looking = true;
      let wait = AGAIN_MS;
      try {
        const read = await now.current.look();
        const page = { ...read, runs: Array.isArray(read.runs) ? read.runs : [] };
        wait = Math.max(LOOK_MS, LOOK_SHARE * (Date.now() - at));
        if (number === next.current.number) {
          told.current = since;
          setWaiting(page);
        }
      } catch {
        // The header says when the server does not answer; the next look brings what is missing.
      }
      next.current = { ...next.current, looking: false, at: Date.now() + wait };
      setLooked((count) => count + 1);
    };
    const timer = setTimeout(() => void look(), Math.max(0, next.current.at - Date.now()));
    return () => clearTimeout(timer);
  }, [project.runs, removedRuns, ready, idle, shown, byStatus, whole, listed, looked]);

  useClock();
  const rows = useMemo(() => withToldStatus(listed, project.runs), [listed, project.runs]);
  const news = useMemo(() => {
    const holds = new Set(listed.map((run) => run.id));
    return waiting?.runs.filter((run) => !holds.has(run.id)) ?? [];
  }, [waiting, listed]);
  // Looked at again at each drawing: a menu that was open closes, a person comes back to the top.
  useEffect(() => {
    if (waiting !== undefined && !list.held && (news.length === 0 || list.atTop())) show(waiting);
  });
  const showNews = useCallback(() => {
    if (waiting !== undefined) show(waiting);
  }, [waiting, show]);
  return { rows, news, showNews, changed };
}

/** Whether the page is in view: a list in a tab behind another one is read again when the person comes back to it. */
function useShown(): boolean {
  const inView = () => typeof document === "undefined" || document.visibilityState !== "hidden";
  const [shown, setShown] = useState(inView);
  useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const look = () => setShown(inView());
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  return shown;
}

/** Draws the list again from time to time, so that "a few seconds ago" does not stand for minutes. */
function useClock(): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((count) => count + 1), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);
}
