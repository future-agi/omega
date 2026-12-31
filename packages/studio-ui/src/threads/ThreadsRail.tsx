// The threads rail (UX spec §3.1, §4.9; LG-057, LG-058, LG-059): 240 px at the left of an entry's screen,
// collapsible with `\` (and by its button), closed by default (the story and the map share the screen; STUDIO-10X §6.3
// has no permanent rail, and the conversation switcher replaces it in S2). Beside the story a closed rail draws nothing
// (`hideWhenClosed`, calm rule 14): `\` or an answer's ⋯ > Show conversations opens it (requestRailOpen). It lists the entry's threads,
// newest first, each a tree of its turns; search and filters; New conversation; and "Send without a conversation"
// (STUDIO-10X §4 words; the API calls it stateless), which makes the next turns belong to no conversation. Selecting a thread or run moves the page there (the URL holds it). Each listed thread is
// shown as the project change stream last told it, with the tool calls waiting now: the store and the rule the run's
// header reads, so a row says what its run's header says, whoever started, continued, decided or cancelled the run.
// The list (which threads, in what order) is read again when a thread is made, renamed, given a run or deleted
// anywhere, and, with a status filter on, when a thread's status changes.
// Its header says how many conversations the agent has, as the server counts them (POST /threads/count), read again
// whenever the list is. Its ⋯ offers "Delete conversations older than…" (not while read-only): the viewer picks an age,
// the rail reads which of the agent's conversations were last updated before then (oldest first), says how many, and
// deletes them only once confirmed, up to 100 per prune request (thread-prune.ts takes ids and an `updatedBefore` the server re-checks).

import { visibleModal } from "../app/read-lifetime.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { StudioClientError, studioThreadExecuting, type StudioClient, type StudioInfo, type StudioThread, type StudioThreadDeleteOptions, type StudioThreadPruneRequest, type StudioThreadPruneResult } from "@omega/studio-protocol/client";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { isRefusalWords, refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { useLoad } from "../app/hooks.js";
import { useDevState } from "../drift/DevEvents.js";
import { Icon } from "../icons/icons.js";
import type { Navigate } from "../router/useRoute.js";
import { STATELESS_LABEL, STATELESS_TITLE } from "../input/stateless-words.js";
import { DeleteThread, deletingNow, harnessSessionOf, THREAD_BUSY } from "./DeleteThread.js";
import { ChatFileRefusal, chatFileName, chatFileText, chatSaveUnavailable, readChat } from "./chat-file.js";
import { ImportThreadAction } from "./ImportThreadAction.js";
import { RailFilters } from "./RailFilters.js";
import { createNamedThread } from "./run-target.js";
import { useToolWaitingRuns } from "../run/shown-run.js";
import { currentThreads, railListKey, railThreads } from "./shown-thread.js";
import { EmptyClears } from "./EmptyClears.js";
import { FeedbackRuns } from "./FeedbackRuns.js";
import { feedbackRunQuery, filtersActive, NO_FILTERS, noMatchWords, threadLabels, threadTitle, type ThreadFilters } from "./thread-words.js";
import { titleRun } from "./title-run.js";
import { useFirstInputs } from "../home/first-inputs.js";
import { ThreadRow } from "./ThreadRow.js";
import { downloadText } from "../story/turn-actions.js";
import { MemoryStays } from "../memory/MemoryStays.js";
import { RetentionNote } from "../runs/RetentionNote.js";
import { Menu } from "./Menu.js";
import { useThreadList } from "./useThreads.js";
import "./threads.css";

export interface ThreadsRailProps {
  readonly entryId: string;
  readonly currentThreadId: string | undefined;
  readonly currentRunId: string | undefined;
  /** Moves when the run shown starts or settles, so the rail reads again. */
  readonly refresh: string;
  readonly stateless: boolean;
  /**
   * The footer's "Send without a conversation" switch; absent where the screen keeps it elsewhere (the agent workspace's
   * Run settings) or cannot send that way (Chat), so the rail never shows a switch that does nothing (calm rule 5).
   */
  readonly setStateless?: ((stateless: boolean) => void) | undefined;
  /** The footer's New conversation (default on); the agent workspace offers it from an answer's ⋯ instead (rule 14). */
  readonly newConversation?: boolean;
  readonly navigate: Navigate;
  /** A thread was renamed or deleted. */
  readonly onChange: () => void;
  /**
   * Open by default on a window at least 1100 px wide, unless the viewer chose otherwise (Chat, where the rail is how a
   * conversation's branches show; one build). Beside the story it stays closed by default.
   */
  readonly openWhenWide?: boolean;
  /** Closed, draw nothing (no Show button): beside the story, where `\` and the answer's ⋯ open it. */
  readonly hideWhenClosed?: boolean;
  /**
   * A window under 1280 px: the list opens beside the story (from 1024) or in its place, so it starts closed, is not
   * remembered open, and closes once a conversation or a turn is picked or New conversation makes one (the story then shows it).
   */
  readonly narrow?: boolean;
  /** The screen changes nothing (a phone-width window): no "Delete conversations older than…". */
  readonly readOnly?: boolean;
}

import { RAIL_OPEN_EVENT, requestRailOpen } from "./rail-open.js";
export { requestRailOpen };

const RAIL_KEY = "omega-studio-threads-rail";
const OPEN_EVENT = RAIL_OPEN_EVENT;
const WIDE_ENOUGH = "(min-width: 1100px)";

export function ThreadsRail(props: ThreadsRailProps): ReactElement | null {
  const { entryId, currentThreadId, currentRunId, navigate } = props;
  const { connection } = useConnection();
  const { generation } = useDevState();
  const entries = useLoad(`rail-entries:${generation}`, async (api) => (await api.entries()).entries);
  const narrow = props.narrow === true;
  const [open, setOpen] = useState(() => !narrow && initialOpen(props.openWhenWide === true));
  // The window narrowed: the list gives the story its place back; widened again, it is as the viewer last left it.
  const wasNarrow = useRef(narrow);
  useEffect(() => {
    if (wasNarrow.current === narrow) return;
    wasNarrow.current = narrow;
    setOpen(narrow ? false : initialOpen(props.openWhenWide === true));
  }, [narrow, props.openWhenWide]);
  const [filters, setFilters] = useState<ThreadFilters>(NO_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [changes, setChanges] = useState(0);
  const [problem, setProblem] = useState<string | undefined>();
  const [deleting, setDeleting] = useState<StudioThread | undefined>();
  const [menu, setMenu] = useState(false);
  // The rail's ⋯: Esc in its menu gives focus back to it.
  const railMore = useRef<HTMLButtonElement>(null);
  const [prune, setPrune] = useState<PruneStep | undefined>();
  const [pruned, setPruned] = useState<string | undefined>();
  // A short line that says what was just done (a rename, a delete); it goes by itself.
  const [notice, setNoticeState] = useState<string | undefined>();
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>();
  const setNotice = (words: string) => {
    setNoticeState(words);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => { if (alive.current) setNoticeState(undefined); }, 6000);
  };
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  // A notice waits while the delete dialog is open (it never covers the dialog), then shows for its full time.
  const dialogOpen = deleting !== undefined;
  useEffect(() => {
    if (dialogOpen) { clearTimeout(noticeTimer.current); return; }
    if (notice === undefined) return;
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => { if (alive.current) setNoticeState(undefined); }, 6000);
  }, [dialogOpen]); // only the dialog opening or closing restarts the wait
  const search = useRef<HTMLInputElement>(null);
  // A prune's reads and batches stop once the rail goes away.
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const isAlive = () => alive.current;
  // The conversation shown now, for a prune that ends after the viewer moved on.
  const shownThread = useRef(currentThreadId);
  shownThread.current = currentThreadId;
  const toolWaits = useToolWaitingRuns();
  const { project, ready, failure, removedThreads, setLeaving } = useProject();
  const info = connection.info;
  const streamed = ready || failure !== undefined;
  // Opening the rail reads the list again: a closed rail reads nothing. Rows show once the change stream's snapshot is in.
  const readKey = `${props.refresh}:${changes}:${railListKey(project, filters.status)}:${open}`;
  const read = useThreadList(entryId, filters, readKey);
  const count = useThreadCount(entryId, readKey);
  const list = streamed ? read : { state: "loading" as const };
  // A feedback key lists the turns with that feedback in place of the conversations.
  const byFeedback = feedbackRunQuery(filters) !== undefined;
  const listed = list.state === "ready" ? railThreads(currentThreads(list.threads, project, removedThreads), toolWaits, filters.status) : [];
  // A rename makes the server list that conversation first (its change time moved); the row keeps its place for a while, so
  // nothing jumps under the pointer, as long as the same conversations are listed.
  const held = useRef<{ readonly ids: readonly string[]; readonly until: number } | undefined>();
  const lastIds = useRef<readonly string[]>([]);
  const keep = held.current;
  const sameSet = keep !== undefined && Date.now() < keep.until && listed.length === keep.ids.length && listed.every((item) => keep.ids.includes(item.thread.id));
  const shown = sameSet ? [...listed].sort((a, b) => keep.ids.indexOf(a.thread.id) - keep.ids.indexOf(b.thread.id)) : listed;
  if (shown.length > 0) lastIds.current = shown.map((item) => item.thread.id);
  // A conversation the server names by its id is titled by its first turn's input, read once (shared with Home and the
  // header): the branch of that turn shown here, else its newest, so a fork of a fork reads as the input it ran with.
  const titleRunFor = (thread: StudioThread) => titleRun(thread, thread.id === currentThreadId ? currentRunId : undefined);
  const firstInputs = useFirstInputs(shown.flatMap((item) => titleRunFor(item.thread) ?? []));
  const titleOf = (thread: StudioThread) => {
    const runId = titleRunFor(thread);
    return threadTitle(thread, runId === undefined ? undefined : firstInputs.get(runId));
  };
  const titles = new Map(shown.map((item) => [item.thread.id, titleOf(item.thread)]));
  const labels = threadLabels(shown.map((item) => item.thread), undefined, titles);
  // Paging moves focus to the list's heading at once: the step just used may not be shown on the new page.
  const railTitle = useRef<HTMLHeadingElement>(null);
  const page = (step: () => void) => () => { step(); railTitle.current?.focus(); };

  // Where focus was when the rail opened: closing it from its backdrop puts focus back there (else on Show chats).
  const openNow = useRef(open);
  openNow.current = open;
  const openedFrom = useRef<Element | null>(null);
  const refocus = useRef(false);
  const showButton = useRef<HTMLButtonElement>(null);
  const toggle = useCallback((next?: boolean) => {
    if (next ?? !openNow.current) openedFrom.current = document.activeElement;
    setOpen((value) => {
      const shown = next ?? !value;
      if (!narrow) {
        try { window.localStorage.setItem(RAIL_KEY, shown ? "open" : "closed"); } catch { /* per viewer only; fine without */ }
      }
      return shown;
    });
  }, [narrow]);
  const dismiss = () => { refocus.current = true; toggle(false); };
  // Show chats (here, or in the header) is gone once the list is open: the list's heading takes the focus it had.
  const intoList = useRef(false);
  const show = useCallback(() => { intoList.current = !openNow.current; toggle(true); }, [toggle]);
  useEffect(() => {
    if (!open || !intoList.current) return;
    intoList.current = false;
    railTitle.current?.focus();
  }, [open]);
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    const back = openedFrom.current;
    openedFrom.current = null;
    if (back instanceof HTMLElement && back.isConnected && back !== document.body) back.focus();
    else showButton.current?.focus();
  }, [open]);
  // Narrow, a pick shows the story with what was picked: the list gives the window back.
  const go: Navigate = useCallback((...args: Parameters<Navigate>) => { navigate(...args); if (narrow) setOpen(false); }, [navigate, narrow]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if ((event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true]") != null) return;
      if (event.key === "\\" && !document.activeElement?.closest('[aria-modal="true"]') && !visibleModal()) { event.preventDefault(); toggle(); }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, show);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener(OPEN_EVENT, show); };
  }, [toggle, show]);

  // A refusal for the caller's role (403) is said in the one reason a control the caller's list turns off says.
  // `busy` is what this action says when a run of the chat works or waits.
  const act = async (what: () => Promise<void>, ability?: "threads:create" | "threads:delete" | "threads:update", busy?: string) => {
    setProblem(undefined);
    try { await what(); setChanges((count) => count + 1); } catch (error) { setProblem((ability === undefined ? undefined : refusedOnAttempt(error, ability, connection.info)) ?? problemWords(error, busy)); }
  };
  // What the caller's list refuses is off where it shows, with the reason (caller-controls.ts).
  // Read from the rail's own connection (useConnection), as the rest of the rail reads it.
  const createRefused = refusedReason(info, "threads:create");
  const deleteRefused = refusedReason(info, "threads:delete");
  const newThread = () => void act(async () => {
    const thread = await connection.call((api) => createNamedThread(api, entryId));
    go({ kind: "thread", threadId: thread.id, runId: undefined, xray: 0 });
  }, "threads:create");
  const rename = (thread: StudioThread, name: string) => void act(async () => {
    held.current = { ids: lastIds.current, until: Date.now() + 15_000 };
    await connection.call((api) => api.updateThread(thread.id, { name }));
    setNotice(`Renamed to “${name}”.`);
    props.onChange();
  }, "threads:update");
  // A full replace, as the API defines; a refusal comes back to the metadata panel, which says it in place.
  const saveMetadata = async (thread: StudioThread, metadata: StudioThread["metadata"]) => {
    try { await connection.call((api) => api.updateThread(thread.id, { metadata })); }
    catch (error) { const refused = refusedOnAttempt(error, "threads:update", connection.info); throw refused === undefined ? error : new Error(refused); }
    setChanges((count) => count + 1);
    props.onChange();
  };
  // A copy opens at once, its newest run selected (the copy of the run this thread shows when it is the newest).
  const copy = (thread: StudioThread) => void act(async () => {
    const copied = await connection.call((api) => api.copyThread(thread.id));
    go({ kind: "thread", threadId: copied.id, runId: copied.lastRunId ?? undefined, xray: 0 });
  }, "threads:create", COPY_BUSY);
  // The chat as a file for another Studio (chat-file.ts); the notice says what to do with it there.
  const saveFile = (thread: StudioThread) => void act(async () => {
    try {
      const chat = await connection.call((api) => readChat(api, thread, new URL(connection.pageLink("/")).origin));
      const file = chatFileName(titleOf(thread));
      downloadText(file, chatFileText(chat));
      setNotice(`Saved as ${file}. In the other Studio, choose “Open a saved chat…” under its chats.`);
    } catch (error) {
      if (!(error instanceof ChatFileRefusal)) throw error;
      setNotice(error.message);
    }
  });
  // The page stays on the thread until the server agrees (a refusal is said in the dialog, on the thread, which stays).
  // Meanwhile the thread is marked as leaving, so the change stream's word that it was deleted shows its entry, where the
  // page then goes, and never a "deleted" screen.
  const remove = (thread: StudioThread, request: StudioThreadDeleteOptions = {}) => void act(async () => {
    const shown = thread.id === currentThreadId;
    if (shown) setLeaving(thread.id, true);
    try {
      await connection.call((api) => api.deleteThread(thread.id, request));
    } catch (error) {
      if (shown) setLeaving(thread.id, false);
      throw error;
    }
    setDeleting(undefined);
    setNotice(`Deleted “${titleOf(thread)}”. It can't be brought back.`);
    if (shown) navigate({ kind: "entry", entryId, runId: undefined, xray: 0 });
    props.onChange();
  }, "threads:delete", THREAD_BUSY);
  const readOnly = props.readOnly === true;
  // Only a menu that can act is shown: something to delete, and a screen that may change things.
  // Not while a prune reads or deletes: one at a time. The list counts only when it shows this agent's conversations.
  const pruneBusy = prune?.step === "reading" || prune?.step === "deleting";
  const canPrune = !readOnly && !pruneBusy && ((count ?? 0) > 0 || (filters.scope === "entry" && shown.length > 0));
  const keepsRuns = info?.store.deletesRuns === false;
  const choosePrune = (days: number) => {
    setPrune({ step: "reading", days });
    // One cutoff for the whole prune: confirm reads again with it, so the age chosen is the age deleted. For all chats it is
    // the newest one's own time: this browser's clock may be behind the server's.
    const age = days === PRUNE_ALL ? Number.POSITIVE_INFINITY : Date.now() - days * DAY_MS;
    connection.call((api) => oldThreadsBefore(api, entryId, age, isAlive)).then(
      ({ ids, lastRuns, capped, newest }) => setPrune((now) => now?.step === "reading" && now.days === days
        ? { step: "confirm", days, before: days === PRUNE_ALL ? newest + 1 : age, ids, lastRuns, capped } : now),
      (error: unknown) => setPrune((now) => now?.step === "reading" && now.days === days ? { step: "failed", message: problemWords(error) } : now)
    );
  };
  // Deleted in batches the server accepts; the page leaves a shown conversation only once the server has deleted it.
  // A batch that fails stops the rest; what earlier batches deleted is still said and acted on. The page leaves the
  // shown conversation only if it was deleted and is still the one shown (the viewer may have moved on meanwhile).
  const confirmPrune = (days: number, before: number, confirmed: readonly string[]) => {
    const deleting: PruneStep = { step: "deleting", days, ids: confirmed };
    setPrune(deleting);
    let shownId: string | undefined;
    // Read the old conversations again with the same cutoff: one updated since the viewer chose is kept.
    void connection.call((api) => oldThreadsBefore(api, entryId, before, isAlive)).then(({ ids: still }) => {
      const old = new Set(still);
      const ids = confirmed.filter((id) => old.has(id));
      shownId = currentThreadId !== undefined && ids.includes(currentThreadId) ? currentThreadId : undefined;
      if (shownId !== undefined) setLeaving(shownId, true);
      return pruneAll((request) => connection.call((api) => api.pruneThreads(request)), ids, isAlive, new Date(before).toISOString(), connection.info)
        .then((outcome): PruneOutcome => ({ ...outcome, changed: (outcome.changed ?? 0) + confirmed.length - ids.length }));
    }, (error: unknown): PruneOutcome => ({ deleted: [], busy: 0, missing: 0, failure: problemWords(error) })).then((result) => {
      if (!alive.current) return;
      const gone = shownId !== undefined && result.deleted.includes(shownId);
      if (shownId !== undefined && !gone) setLeaving(shownId, false);
      setPrune((now) => now === deleting ? undefined : now);
      setPruned(prunedWords(result));
      setChanges((value) => value + 1);
      if (gone && shownThread.current === shownId) navigate({ kind: "entry", entryId, runId: undefined, xray: 0 });
      if (result.deleted.length > 0) props.onChange();
    });
  };
  // Whether a run of the thread the dialog names executes now (as the change stream last told it): deleting is refused.
  const deletingShown = deleting === undefined ? undefined : deletingNow(project.threads, deleting);
  const executing = deletingShown !== undefined && studioThreadExecuting(deletingShown.runs);

  if (!open) {
    if (props.hideWhenClosed === true) return null;
    return (
      <aside className="rail rail-closed" aria-label="Chats" data-testid="threads-rail" data-open="false">
        <button ref={showButton} type="button" className="icon-button" aria-label="Show chats ( \ )" title="Show chats ( \ )" onClick={show}
          data-testid="rail-toggle">
          <Icon name="expand" />
        </button>
      </aside>
    );
  }
  const shownRail = (
    <aside className="rail" aria-label="Chats" data-testid="threads-rail" data-open="true">
      <header className="rail-head">
        <div className="rail-heading">
          <h2 ref={railTitle} className="rail-title" tabIndex={-1} data-testid="rail-title">Chats</h2>
          {count !== undefined && <span className="rail-count" data-testid="rail-count">{chats(count)}</span>}
        </div>
        {canPrune && (
          <div className="rail-menu-wrap">
            <button ref={railMore} type="button" className="icon-button" aria-haspopup="menu" aria-expanded={menu} aria-label="More for chats"
              onClick={() => setMenu((value) => !value)} data-testid="rail-menu">
              <span aria-hidden="true">⋯</span>
            </button>
            {menu && (
              <Menu close={() => setMenu(false)} back={railMore} items={[
                { label: "Delete chats…", testId: "rail-prune", refused: deleteRefused,
                  act: () => { setPruned(undefined); setPrune({ step: "age" }); } }
              ]} />
            )}
          </div>
        )}
        <button type="button" className="icon-button rail-hide" aria-label="Hide chats ( \ )" title="Hide chats ( \ )" onClick={dismiss}
          data-testid="rail-toggle">
          <Icon name="back" />
        </button>
      </header>
      <RailFilters filters={filters} change={setFilters} open={filtersOpen} toggle={() => setFiltersOpen((value) => !value)} searchRef={search} />
      <div className="rail-body">
        {prune !== undefined && !readOnly && (
          <PrunePanel step={prune} keepsRuns={keepsRuns} choose={choosePrune}
            confirm={confirmPrune} close={() => setPrune(undefined)} />
        )}
        {pruned !== undefined && <p className="quiet rail-note" role="status" data-testid="prune-result">{pruned}</p>}
        {byFeedback && <FeedbackRuns entryId={entryId} filters={filters} change={setFilters} go={go} />}
        {!byFeedback && list.state === "loading" && <p className="quiet rail-note">Loading chats…</p>}
        {!byFeedback && list.state === "failed" && <p className="problem rail-note" role="alert">Something went wrong: {list.message}</p>}
        {!byFeedback && list.state === "ready" && shown.length === 0 && (
          <div className="quiet rail-note" data-testid="rail-empty" {...(filtersActive(filters) ? { "data-filtered": "true" } : {})}>
            {/* Whatever emptied the list (the server's answer, or this page's own rules for status and recency), a filter in use is named and cleared in place. */}
            <p>{!filtersActive(filters) ? "No chats. Send a message to start one."
              : noMatchWords(filters).replace("s match", list.total > 0 ? "s on this page match" : "s match")}</p>
            {filtersActive(filters) && <EmptyClears filters={filters} change={setFilters} />}
          </div>
        )}
        {!byFeedback && list.state === "ready" && shown.length > 0 && (
          <ul className="thread-list" data-testid="thread-list" data-total={list.total}>
            {shown.map((item) => (
              <ThreadRow
                key={item.thread.id} labelled={labels.get(item.thread.id)} name={titles.get(item.thread.id)} shown={item} current={item.thread.id === currentThreadId}
                currentRunId={item.thread.id === currentThreadId ? currentRunId : undefined}
                showEntry={filters.scope === "all"} shownField={filters.shownField.trim() || undefined} rename={rename} saveMetadata={saveMetadata} askDelete={(asked) => { setProblem(undefined); setDeleting(asked); }} copy={copy}
                copyUnavailable={createRefused ?? (entries.state !== "ready" || !entries.value.some((entry) => entry.id === item.thread.entryId)
                  ? "Entry details are unavailable; copying is disabled"
                  : entries.value.find((entry) => entry.id === item.thread.entryId)?.kind === "omega-agent"
                    ? "Omega Agents sessions are append-only; start a new chat instead" : undefined)}
                saveFile={saveFile} saveUnavailable={chatSaveUnavailable(entries.state === "ready"
                  ? entries.value.find((entry) => entry.id === item.thread.entryId)?.kind : undefined, item.runs)}
                openThread={(item) => go({ kind: "thread", threadId: item.id, runId: item.lastRunId ?? undefined, xray: 0 })}
                openRun={(item, runId) => go({ kind: "thread", threadId: item.id, runId, xray: 0 })}
              />
            ))}
          </ul>
        )}
        {!byFeedback && list.state === "ready" && (shown.length > 0 || list.total > 0) && (
          <p className="quiet rail-note" role="status" data-testid="thread-page-count">
            {shown.length !== list.total ? `Showing ${shown.length} of ${chats(list.total)}.`
              // Under a filter the header keeps the agent's total, so the foot says how many of those match.
              : filtersActive(filters) && count !== undefined && count !== list.total ? `${list.total} of ${chats(count)} match.`
              : `${chats(list.total)}.`}
          </p>
        )}
        {/* How long these chats stay. An Omega Agents chat is never cleaned up. */}
        {!byFeedback && list.state === "ready" && !harnessSessionOf(entries, entryId) && <RetentionNote of="chats" rule={shown.length > 0} className="quiet rail-note" />}
        {/* Only a page step that can act is shown (calm: no disabled control on screen); one page shows none. */}
        {!byFeedback && streamed && (read.canPrevious || read.canNext) && (
          <nav className="rail-note" aria-label="Chat pages">
            {read.canPrevious && <button type="button" className="link-button" onClick={page(read.previous)} data-testid="thread-previous-page">Previous</button>}
            {read.canPrevious && read.canNext && " · "}
            {read.canNext && <button type="button" className="link-button" onClick={page(read.next)} data-testid="thread-next-page">Next</button>}
          </nav>
        )}
        {problem !== undefined && deleting === undefined && <p className="problem rail-note" role="alert">{isRefusalWords(problem) || problem === COPY_BUSY ? problem : `Something went wrong: ${problem}`}</p>}
        {/* A chat saved as a file in another Studio, opened here as a new chat. */}
        <ImportThreadAction navigate={go} />
      </div>
      {/* Over the foot of the list, so it never pushes a row. */}
      {notice !== undefined && deleting === undefined && <p className="rail-notice" role="status" data-testid="rail-notice">{notice}</p>}
      {(props.newConversation !== false || props.setStateless !== undefined) && (
        <footer className="rail-foot">
          {props.newConversation !== false && (
            <button type="button" className="button" data-variant="secondary" onClick={newThread} data-testid="thread-new"
              disabled={createRefused !== null} title={createRefused ?? undefined}>
              <Icon name="expand" size={14} /> New chat
            </button>
          )}
          {props.newConversation !== false && createRefused !== null && (
            <span className="quiet">{createRefused}</span>
          )}
          {props.setStateless !== undefined && (
            <label className="rail-stateless" title={STATELESS_TITLE}>
              <input type="checkbox" checked={props.stateless} onChange={(event) => props.setStateless?.(event.target.checked)} data-testid="stateless-toggle" />
              {STATELESS_LABEL}
            </label>
          )}
        </footer>
      )}
      {deleting !== undefined && deletingShown !== undefined && (
        <DeleteThread thread={deletingShown} name={titleOf(deletingShown)} problem={problem} executing={executing} keepsRuns={info?.store.deletesRuns === false}
          harnessSession={harnessSessionOf(entries, deletingShown.entryId)}
          confirm={(request) => remove(deleting, request)} keep={() => { setDeleting(undefined); setProblem(undefined); }} />
      )}
    </aside>
  );
  // Over the story on a narrow window (threads.css), the open rail has a scrim: under 1100 px it dims the rest of the page nearly
  // to opaque, so its words do not read past the rail's edge, and a tap on it closes the rail, as Hide does. Hidden on a wide
  // window and where the rail is in the flow.
  return <>{shownRail}<div className="rail-scrim" data-testid="rail-scrim" aria-hidden="true" onClick={dismiss} /></>;
}

/** The ages "Delete conversations older than…" offers, in days. */
export const PRUNE_AGES: readonly number[] = [7, 30, 90];
/** The age that takes every chat of the agent, also one of just now. */
export const PRUNE_ALL = 0;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The prune request's limit (thread-prune.ts). */
const PRUNE_BATCH = 100;

type PruneStep =
  | { readonly step: "age" }
  | { readonly step: "reading"; readonly days: number }
  | { readonly step: "confirm"; readonly days: number; readonly before: number; readonly ids: readonly string[]; readonly lastRuns: readonly string[]; readonly capped: boolean }
  | { readonly step: "deleting"; readonly days: number; readonly ids: readonly string[] }
  | { readonly step: "failed"; readonly message: string };

function chats(count: number): string {
  return `${count} ${count === 1 ? "chat" : "chats"}`;
}

/** The server's count of the agent's conversations, read again when `refresh` moves; undefined while unknown or unreadable. */
function useThreadCount(entryId: string, refresh: string): number | undefined {
  const { connection, epoch, gate } = useConnection();
  // The client changes when the page's key is accepted again; a count read with the old one is not shown.
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api, () => connection.api);
  const ready = gate.kind === "ready";
  const [result, setResult] = useState<{ target: object; count: number | undefined }>();
  const target = useMemo(() => ({}), [connection, api, epoch, entryId]);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    // A count that cannot be read only leaves the header without one; it says nothing about the connection.
    api.countThreads({ entry: entryId }).then(
      (answer) => {
        const value: unknown = typeof answer === "object" && answer !== null && Object.hasOwn(answer, "count") ? answer.count : undefined;
        if (live && connection.api === api) setResult({ target, count: typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined });
      },
      () => { if (live && connection.api === api) setResult({ target, count: undefined }); }
    );
    return () => { live = false; };
  }, [connection, api, ready, entryId, target, refresh]);
  return ready && result?.target === target ? result.count : undefined;
}

/** The agent's conversations last updated before `days` ago, oldest first, read a page at a time (without their content). */
export async function oldThreadIds(api: StudioClient, entryId: string, days: number, now: number): Promise<string[]> {
  return (await oldThreadsBefore(api, entryId, now - days * DAY_MS)).ids;
}

/** At most this many conversations are collected for one prune. */
export const PRUNE_CAP = 1000;

/**
 * The agent's conversations last updated before `before` (ms), oldest first, at most PRUNE_CAP (`capped`: there were
 * more); reading stops early once `alive` says the rail went away. `lastRuns`: the last run of each that has one, newest first.
 */
export async function oldThreadsBefore(
  api: StudioClient, entryId: string, before: number, alive: () => boolean = () => true
): Promise<{ readonly ids: string[]; readonly lastRuns: string[]; readonly capped: boolean; readonly newest: number }> {
  const ids: string[] = [], runs: string[] = [];
  /** When the newest of them was updated; 0 for none. */
  let newest = 0;
  const done = (capped = false) => ({ ids, lastRuns: runs.reverse(), capped, newest });
  for (let offset = 0; ;) {
    if (!alive()) return done();
    const page = await api.listThreads({ entry: entryId, select: "updatedAt,lastRunId", sort: "updatedAt", order: "asc", limit: String(PRUNE_BATCH), offset: String(offset) });
    const rows: readonly unknown[] = Object.hasOwn(page, "threads") && Array.isArray(page.threads) ? page.threads : [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) return done();
      const id: unknown = Object.hasOwn(row, "id") ? (row as { id: unknown }).id : undefined;
      const at: unknown = Object.hasOwn(row, "updatedAt") ? (row as { updatedAt: unknown }).updatedAt : undefined;
      const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
      // Sorted oldest first: the first conversation that is not old enough (or cannot be read) ends the list.
      if (typeof id !== "string" || !Number.isFinite(time) || time >= before) return done();
      if (ids.length === PRUNE_CAP) return done(true);
      ids.push(id);
      newest = time;
      const lastRun: unknown = Object.hasOwn(row, "lastRunId") ? (row as { lastRunId: unknown }).lastRunId : undefined;
      if (typeof lastRun === "string") runs.push(lastRun);
    }
    const next: unknown = Object.hasOwn(page, "nextOffset") ? page.nextOffset : null;
    if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= offset) return done();
    // A full collection ends here without another read: the server has more, which may be old too.
    if (ids.length === PRUNE_CAP) return done(true);
    offset = next;
  }
}

export interface PruneOutcome {
  readonly deleted: readonly string[];
  /** Skipped: a run of the conversation was executing. */
  readonly busy: number;
  /** Skipped: already gone, or not this caller's to delete (the server does not say which). */
  readonly missing: number;
  /** A batch failed; later batches were not sent. */
  readonly failure?: string;
  /** Kept: updated since the viewer chose the age. */
  readonly changed?: number;
}

/** Prunes the ids in batches of at most 100, in order, stopping at the first batch that fails; never rejects. */
export async function pruneAll(
  prune: (request: StudioThreadPruneRequest) => Promise<StudioThreadPruneResult>, ids: readonly string[], alive: () => boolean = () => true, updatedBefore?: string,
  /** What the server said of this caller (the connection's info), for the words a refusal is said in (caller-may.ts). */
  info?: StudioInfo
): Promise<PruneOutcome> {
  const deleted: string[] = [];
  let busy = 0, missing = 0, changed = 0;
  for (let at = 0; at < ids.length && alive(); at += PRUNE_BATCH) {
    let result: StudioThreadPruneResult;
    try { result = await prune({ threadIds: ids.slice(at, at + PRUNE_BATCH), strategy: "delete", ...(updatedBefore === undefined ? {} : { updatedBefore }) }); }
    catch (error) { return { deleted, busy, missing, ...(changed > 0 ? { changed } : {}), failure: refusedOnAttempt(error, "threads:delete", info) ?? problemWords(error) }; }
    const gone: readonly unknown[] = Object.hasOwn(result, "deleted") && Array.isArray(result.deleted) ? result.deleted : [];
    for (const item of gone) {
      const id: unknown = typeof item === "object" && item !== null && Object.hasOwn(item, "threadId") ? (item as { threadId: unknown }).threadId : undefined;
      if (typeof id === "string") deleted.push(id);
    }
    const skipped: readonly unknown[] = Object.hasOwn(result, "skipped") && Array.isArray(result.skipped) ? result.skipped : [];
    for (const item of skipped) {
      const code: unknown = typeof item === "object" && item !== null && Object.hasOwn(item, "code") ? (item as { code: unknown }).code : undefined;
      if (code === "thread_busy") busy++; else if (code === "thread_changed") changed++; else missing++;
    }
  }
  return { deleted, busy, missing, ...(changed > 0 ? { changed } : {}) };
}

/** What the rail says once a prune is done (or stopped). */
export function prunedWords(outcome: PruneOutcome): string {
  const count = outcome.deleted.length;
  const words = [count === 0 ? "No chats were deleted." : `Deleted ${chats(count)}.`];
  if (outcome.busy > 0) words.push(`${outcome.busy === 1 ? "1 was" : `${outcome.busy} were`} kept because a run was executing; try again once it ends.`);
  const changed = outcome.changed ?? 0;
  if (changed > 0) words.push(`${chats(changed)} changed since you chose; ${changed === 1 ? "it was" : "they were"} kept.`);
  if (outcome.missing > 0) words.push(`${outcome.missing === 1 ? "1 was" : `${outcome.missing} were`} already gone or not yours to delete.`);
  // A refusal for the caller's role is said as the one reason; trying again would not change it.
  if (outcome.failure !== undefined) words.push(isRefusalWords(outcome.failure) ? `${outcome.failure}.` : `Then something went wrong, so the rest were not deleted: ${outcome.failure}. Try again to delete them.`);
  return words.join(" ");
}

interface PrunePanelProps {
  readonly step: PruneStep;
  readonly keepsRuns: boolean;
  readonly choose: (days: number) => void;
  readonly confirm: (days: number, before: number, ids: readonly string[]) => void;
  readonly close: () => void;
}

/** "Delete conversations older than…", inline at the top of the rail: pick an age, see how many, confirm. */
function PrunePanel({ step, keepsRuns, choose, confirm, close }: PrunePanelProps): ReactElement {
  const keep = (label: string) => <button type="button" className="button" data-variant="secondary" onClick={close} data-testid="prune-cancel">{label}</button>;
  return (
    <div className="rail-prune" role="group" aria-label="Delete old chats" data-testid="prune-panel"
      onKeyDown={(event) => { if (event.key === "Escape" && step.step !== "deleting") { event.stopPropagation(); close(); } }}>
      {step.step === "age" && (<>
        <p className="sheet-text">Delete this agent's chats not updated in the last:</p>
        <div className="rail-prune-actions">
          {PRUNE_AGES.map((days) => (
            <button key={days} type="button" className="button" data-variant="secondary" onClick={() => choose(days)} data-testid="prune-age">{days} days</button>
          ))}
          <button type="button" className="button" data-variant="secondary" onClick={() => choose(PRUNE_ALL)} data-testid="prune-all">All chats</button>
          {keep("Cancel")}
        </div>
      </>)}
      {step.step === "reading" && <p className="quiet" role="status">{step.days === PRUNE_ALL ? "Finding this agent's chats…" : `Finding chats not updated in the last ${step.days} days…`}</p>}
      {step.step === "confirm" && step.ids.length === 0 && (<>
        <p className="sheet-text" role="status">{step.days === PRUNE_ALL ? "This agent has no chats." : `This agent has no chats older than ${step.days} days.`} Nothing was deleted.</p>
        <div className="rail-prune-actions">{keep("Close")}</div>
      </>)}
      {step.step === "confirm" && step.ids.length > 0 && (<>
        <p className="sheet-text" role="alert">
          {step.days === PRUNE_ALL ? `Delete ${step.capped ? "" : "all of "}this agent's chats (${step.ids.length.toLocaleString("en-US")})?` : `Delete ${chats(step.ids.length)} not updated in the last ${step.days} days?`}{" "}
          {keepsRuns ? "Their runs stay in the workflow's own run store, which Studio does not delete from." : "Their runs are deleted with them."}
          {" "}This can't be undone.
          {step.capped && ` These are the oldest ${PRUNE_CAP.toLocaleString("en-US")}; run it again for more.`}
        </p>
        <MemoryStays runIds={step.lastRuns} />
        <div className="rail-prune-actions">
          <button type="button" className="button" data-variant="danger" onClick={() => confirm(step.days, step.before, step.ids)} data-testid="prune-confirm">
            Delete {chats(step.ids.length)}
          </button>
          {keep("Keep them")}
        </div>
      </>)}
      {step.step === "deleting" && <p className="quiet" role="status">Deleting {chats(step.ids.length)}…</p>}
      {step.step === "failed" && (<>
        <p className="problem" role="alert">Something went wrong: {step.message}</p>
        <div className="rail-prune-actions">{keep("Close")}</div>
      </>)}
    </div>
  );
}

/** What a refused copy of a chat says while a run of it works or waits for a person. */
export const COPY_BUSY = "This chat can't be copied while a turn runs or waits for you. Answer it or stop it, then copy the chat.";

/** A refusal in words: the server's `thread_busy` as the action asked for says it, anything else as it came. */
function problemWords(error: unknown, busy?: string): string {
  if (busy !== undefined && error instanceof StudioClientError && error.code === "thread_busy") return busy;
  return error instanceof Error ? error.message : String(error);
}

/** Whether the rail starts open: as the viewer last left it, else closed (open on a wide window where `openWhenWide`). */
export function initialOpen(openWhenWide: boolean): boolean {
  try {
    const kept = window.localStorage.getItem(RAIL_KEY);
    if (kept === "open" || kept === "closed") return kept === "open";
  } catch { /* per viewer only */ }
  return openWhenWide && window.matchMedia(WIDE_ENOUGH).matches;
}
