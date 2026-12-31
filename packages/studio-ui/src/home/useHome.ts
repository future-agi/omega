// Home's data as React state: one concern. The entries (read again when a new worker loads the project), each
// runnable agent's declared input schema, and from the project change stream (live, no polling) the newest
// conversations, each agent's last run and what waits for a person. A conversation with no name of its own ("Thread N",
// or its id) is titled by its first input (conversation-title.ts), read once per run. `now` moves every 30 s so
// "3 min ago" stays true. Home mounted again shows what it last read (home-memory.ts) while it reads afresh, and while
// the page cannot reach omega dev it shows only that: never a load that cannot end, nor a failed read under the banner.
// A failed entries read can be read again in place (`retryEntries`), without a worker or key change. Each agent's
// schema read settles as ready or failed (`schemaStates`); the cards still wait for the whole read.

import { useEffect, useMemo, useState } from "react";
import { getRunTraceTree, type StudioEntry, type StudioEntrySchemas, type StudioInterrupt, type StudioThread, type StudioTraceTree } from "@omega/studio-protocol/client";
import { useLoad, type Loaded } from "../app/hooks.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection, useLive } from "../connection/ConnectionProvider.js";
import { useDevState } from "../drift/DevEvents.js";
import { keptEntryLabel, lookUpEntryLabel } from "../story/agent-name.js";
import { conversationTitle, firstRunToRead, ownName } from "./conversation-title.js";
import { useFirstInputs } from "./first-inputs.js";
import { homeShown, keepHome, keptHome, type HomeSnapshot } from "./home-memory.js";
import { askedLastRuns, askingRuns, type AskedLastRun } from "./asked-last-runs.js";
import { useWithdrawnQuestions } from "./withdrawn-questions.js";
import { homeLists, lastRuns, recentRows, type HomeLists, type LastRun, type RecentRow } from "./home-model.js";

export interface HomeData {
  readonly entries: Loaded<readonly StudioEntry[]>;
  readonly lists: HomeLists;
  readonly schemas: ReadonlyMap<string, StudioEntrySchemas>;
  readonly schemaStates: ReadonlyMap<string, Loaded<StudioEntrySchemas>>;
  readonly retryEntries: () => void;
  readonly retrying: boolean;
  readonly last: ReadonlyMap<string, LastRun>;
  /** Each agent's newest run another agent's ask started, from the newest turns' traces (asked-last-runs.ts). */
  readonly asked?: ReadonlyMap<string, AskedLastRun>;
  readonly recent: readonly RecentRow[];
  /** What waited for a person until its run was cut off (withdrawn-questions.ts). */
  readonly withdrawn?: readonly StudioInterrupt[];
  /**
   * Titles of the conversations Home names (Recent and Waiting for you), by thread id: the title, null when it has
   * neither a name nor words in its first input, absent while its first input is being read.
   */
  readonly titles: ReadonlyMap<string, string | null>;
  /** The change stream has sent its first snapshot (Recent and Last run are known). */
  readonly known: boolean;
  readonly now: number;
}

const EMPTY_LISTS: HomeLists = { agents: [], attention: [] };
const NO_ENTRIES: readonly StudioEntry[] = [];

export function useHome(): HomeData {
  const { generation } = useDevState();
  const { connection, epoch } = useConnection();
  const live = useLive();
  const store = useProject();
  const [retry, setRetry] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryEntries = () => { setRetrying(true); setRetry((value) => value + 1); };
  const loadedNow = useLoad(`home-entries:${generation}:${retry}`, async (api) => {
    try { return (await api.entries()).entries; }
    finally { setRetrying(false); }
  });
  const freshIds = loadedNow.state === "ready" ? homeLists(loadedNow.value).agents.map((entry) => entry.id).join("\n") : "";
  const schemaList = useLoad(`home-schemas:${generation}:${freshIds}`, async (api) => {
    const agents = loadedNow.state === "ready" ? homeLists(loadedNow.value).agents : [];
    // One read for every card; each agent's schema settles as ready or failed (a failed one is not free-form JSON input).
    const reads = await Promise.all(agents.map((entry) => api.entrySchemas(entry.id).then(
      (value): Loaded<StudioEntrySchemas> => ({ state: "ready", value }),
      (error: unknown): Loaded<StudioEntrySchemas> => ({ state: "failed", message: error instanceof Error ? error.message : String(error) })
    )));
    return {
      ids: freshIds,
      list: reads.map((read) => (read.state === "ready" ? read.value : undefined)),
      states: new Map<string, Loaded<StudioEntrySchemas>>(agents.map((entry, index) => [entry.id, reads[index] ?? { state: "loading" }]))
    };
  });
  // The cards wait for their agents' schemas (an ask box or a form), so nothing on them changes shape after it shows.
  const fresh = useMemo<HomeSnapshot | undefined>(() => (
    loadedNow.state === "ready" && schemaList.state === "ready" && schemaList.value.ids === freshIds
      ? { entries: loadedNow.value, schemas: schemaList.value } : undefined
  ), [loadedNow, schemaList, freshIds]);
  // Kept under the key it was read with: a new key's read stores its own (an older read is not carried across a restart).
  useEffect(() => {
    if (fresh !== undefined) keepHome(connection, epoch, fresh);
    // `epoch` is read when `fresh` lands, never on its own change (that would file an older read under a new key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, fresh]);
  const shown = homeShown({
    fresh, entries: loadedNow, schemasFailed: schemaList.state === "failed", memory: keptHome(connection, epoch), live
  });
  // An agent whose file does not load keeps the label it last had (omega dev names it by its id meanwhile), in Needs
  // attention, in Recent and in what waits, as in its workspace (story/agent-name.ts). Labels are kept only from this
  // mount's own read: what Home last read (its page-life snapshot) can be older than a label kept since, so it only
  // looks one up and never puts an older label back.
  const read = shown.entries.state === "ready" ? shown.entries.value : undefined;
  const own = loadedNow.state === "ready" && read === loadedNow.value;
  const shownEntries = useMemo(() => read?.map((entry) => ({
    ...entry, label: (own ? keptEntryLabel : lookUpEntryLabel)(connection, epoch, entry.id, entry) ?? entry.label
  })), [read, own, connection, epoch]);
  const entries = shownEntries ?? NO_ENTRIES;
  const lists = useMemo(() => (shownEntries === undefined ? EMPTY_LISTS : homeLists(shownEntries)), [shownEntries]);
  const schemas = useMemo(() => new Map(
    (shown.schemas?.list ?? []).flatMap((item) => (item === undefined ? [] : [[item.entryId, item] as const]))
  ), [shown.schemas]);
  const recent = useMemo(() => recentRows(store.project.threads, entries), [store.project.threads, entries]);
  const last = useMemo(() => lastRuns(store.project.runs), [store.project.runs]);
  // Each agent's newest turns are read for the runs their asks started, a turn again only when its status moves (the change
  // stream says so); a turn read at a status is kept, so a new turn reads only itself.
  const asking = useMemo(() => askingRuns(store.project.runs, lists.agents.map((entry) => entry.id)), [store.project.runs, lists.agents]);
  const traced = (connection.info?.capabilities ?? []).includes("trace");
  const askingKey = traced ? asking.map((run) => `${run.runId}:${run.status}`).join(",") : "";
  const [askedKept] = useState(() => new Map<string, StudioTraceTree>());
  const askedRead = useLoad(`home-asked:${askingKey}`, async (api) => askingKey === "" ? [] : (await Promise.all(asking.map((run) => {
    const key = `${run.runId}:${run.status}`;
    const kept = askedKept.get(key);
    if (kept !== undefined) return [{ entryId: run.entryId, tree: kept }];
    return getRunTraceTree(api, run.runId).then((tree) => { askedKept.set(key, tree); return [{ entryId: run.entryId, tree }]; }, () => []);
  }))).flat());
  const askedTrees = askedRead.state === "ready" ? askedRead.value : undefined;
  const asked = useMemo(() => askedLastRuns(askedTrees ?? [], (id) => entries.find((entry) => entry.id === id)?.label ?? id), [askedTrees, entries]);
  const [now, setNow] = useState(() => Date.now());
  const withdrawn = useWithdrawnQuestions(store.project, now);
  // The conversations Home names: Recent's rows and those of what waits or waited (such a one may be older than Recent's five).
  const named = new Map<string, Pick<StudioThread, "id" | "name" | "runs">>(recent.map((row) => [row.threadId, row.thread]));
  for (const decision of [...store.decisions, ...withdrawn]) {
    const thread = decision.threadId === null ? undefined : store.project.threads[decision.threadId];
    if (thread !== undefined) named.set(thread.id, thread);
  }
  const inputs = useFirstInputs([...named.values()].flatMap((thread) => firstRunToRead(thread) ?? []));
  const titles = new Map<string, string | null>();
  for (const thread of named.values()) {
    const runId = firstRunToRead(thread);
    if (ownName(thread).name === undefined && runId !== undefined && !inputs.has(runId)) continue;
    titles.set(thread.id, conversationTitle(thread, runId === undefined ? undefined : inputs.get(runId) ?? undefined) ?? null);
  }
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  // Times are read against the newest record too, so a run that just ended never reads "in the future".
  useEffect(() => { setNow(Date.now()); }, [store.version]);
  const schemaStates = shown.schemas?.states ?? new Map([...schemas].map(([id, value]) => [id, { state: "ready", value } as const]));
  return { entries: shownEntries === undefined ? shown.entries : { state: "ready", value: shownEntries }, lists, schemas, schemaStates, retryEntries, retrying, last, asked, recent, withdrawn, titles, known: store.ready, now };
}
