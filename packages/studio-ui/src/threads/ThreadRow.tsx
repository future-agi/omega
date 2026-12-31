// One conversation in the list (UX spec §4.9): its name, its status on the line under the name, and, opened, its
// turns as a tree under it ("Turn 1", "Turn 2", each with its status word; a branch of a turn, a fork ⑂ or replay ↻,
// "Branch 2" indented under the run it came from: rail-turns.ts). No run id is shown, not even in a title (rule 9). Double-click the name (or its ⋯ menu) to rename it; the menu also copies it (an independent copy, opened at
// once) and deletes it, after a confirmation that names it. A Continue stays inside its run. The mark and the rows
// are one reading (shown-thread.ts): the thread's word is the word of the row that decides it, and each row says
// what its run's header says (a run whose tool call waits for a person is Waiting for you; the server says running). A
// succeeded turn of any listed conversation says how its asks settled ("Turn complete · 2 asks answered (1 collected
// later); 1 refused by policy", "Turn complete · 1 ask still open (...)"). While a child runs it also says
// "… · 1 subagent running" with the running look (turn-subagents.ts); the conversation's own status line adds up
// the children of all its succeeded turns, while ask outcomes are on their turn's row. The turn row's label wraps
// inside the rail.

import { Suspense, useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import type { StudioThread } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { refusedReason } from "../connection/caller-may.js";
import { runStatusLook } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
import { relationMark } from "../run-tree/run-tree.js";
import { routeLink } from "../router/step-link.js";
import { BranchCount } from "./BranchCount.js";
import { railTitle, railTurnRows } from "./rail-turns.js";
import { ForkEditWords, ForkName } from "./EditedAt.js";
import { OpenRunMark } from "./OpenRunMark.js";
import { RunMark } from "./RunMark.js";
import type { RailThread } from "./shown-thread.js";
import { threadName, type ThreadLabel } from "./thread-words.js";
import { Menu } from "./Menu.js";
import { subagentsRunningLook, useThreadRowConnection, useTurnsSubagentsRunning, withAskWords } from "./turn-subagents.js";

/** The run statuses of a turn that ended: one of them may have collected an earlier turn's open ask. */
const ENDED: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

// A conversation's metadata panel loads the first time one is opened, so the first page does not carry it.
const ThreadMetadata = lazyPart("Metadata", async () => (await import("./ThreadMetadata.js")).ThreadMetadata);

export interface ThreadRowProps {
  readonly shown: RailThread;
  readonly current: boolean;
  readonly currentRunId: string | undefined;
  readonly showEntry: boolean;
  readonly openThread: (thread: StudioThread) => void;
  readonly openRun: (thread: StudioThread, runId: string) => void;
  readonly rename: (thread: StudioThread, name: string) => void;
  readonly askDelete: (thread: StudioThread) => void;
  readonly copy: (thread: StudioThread) => void;
  /** Replaces the thread's metadata; rejects with the server's refusal. */
  readonly saveMetadata: (thread: StudioThread, metadata: StudioThread["metadata"]) => Promise<void>;
  readonly copyUnavailable?: string | undefined;
  /** Saves the chat as a file that another Studio opens (chat-file.ts); not offered without it. */
  readonly saveFile?: ((thread: StudioThread) => void) | undefined;
  readonly saveUnavailable?: string | undefined;
  /** The state field (dot path) the list shows under each conversation. */
  readonly shownField?: string | undefined;
  /** What the row reads and when it last changed (thread-words.ts threadLabels); the name alone without it. */
  readonly labelled?: ThreadLabel | undefined;
  /** What the list calls it (thread-words.ts threadTitle), for its controls' names and title; threadName without it. */
  readonly name?: string | undefined;
}

export function ThreadRow(props: ThreadRowProps): ReactElement {
  const { shown, current, currentRunId, showEntry, openThread, openRun } = props;
  const { thread, status, look, runs } = shown;
  const connection = useThreadRowConnection();
  // Each succeeded turn's row carries its children's running count; the thread's own status line adds them up. Every
  // listed conversation reads them, viewed or not. Any turn that ends (succeeded, failed or stopped) may have collected
  // an earlier turn's open ask, so that turn is read again.
  const turns = useTurnsSubagentsRunning(connection, runs.filter((run) => run.status === "succeeded").map((run) => run.id),
    runs.filter((run) => ENDED.has(run.status)).map((run) => run.id));
  const [open, setOpen] = useState(current);
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const [showMetadata, setShowMetadata] = useState(false);
  // Delete… is off, with the reason, for a caller the server's list refuses deleting conversations.
  const deleteRefused = refusedReason(connection?.info, "threads:delete");
  // Rename (its menu item, or a double-click on the name) is off the same way for a caller the list refuses changing conversations.
  const renameRefused = refusedReason(connection?.info, "threads:update");
  const root = useRef<HTMLLIElement>(null);
  // Hide unmounts the metadata panel with focus on it; focus goes back to the More button the panel was opened from.
  const more = useRef<HTMLButtonElement>(null);
  const [copyResult, setCopyResult] = useState<{ readonly link: string; readonly copied: boolean }>();
  const link = typeof window === "undefined" ? undefined
    : routeLink(window.location.href, { kind: "thread", threadId: thread.id, runId: undefined, xray: 0 });
  const feedback = copyResult?.link === link ? copyResult : undefined;
  const copyLink = async () => {
    if (link === undefined) return;
    setCopyResult(undefined);
    try {
      await navigator.clipboard.writeText(link);
      setCopyResult({ link, copied: true });
    } catch {
      setCopyResult({ link, copied: false });
    }
  };
  useEffect(() => {
    if (feedback === undefined) return;
    const away = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setCopyResult(undefined); };
    // Not on the press: the rows below would move up under the pointer, and the browser would make no click of it.
    document.addEventListener("click", away, true);
    return () => document.removeEventListener("click", away, true);
  }, [feedback]);
  useEffect(() => { if (current) setOpen(true); }, [current]);
  const name = props.name ?? threadName(thread);
  return (
    <li ref={root} className="thread" data-testid="thread-row" data-thread-id={thread.id} data-status={status} data-current={current}
      data-deciding-run={shown.decidingRunId ?? undefined} onKeyDown={(event) => { if (event.key === "Escape") setCopyResult(undefined); }}>
      <div className="thread-head">
        <button type="button" className="icon-button thread-caret" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} turns of ${name}`}
          onClick={() => setOpen((value) => !value)} data-testid="thread-caret">
          <Icon name={open ? "collapse" : "expand"} size={14} />
        </button>
        {editing
          ? <RenameField name={thread.name === thread.id ? "" : thread.name} done={(next) => {
            setEditing(false);
            if (next !== undefined && next.trim() !== "" && next !== thread.name) props.rename(thread, next.trim());
          }} />
          : (
            <button type="button" className="thread-name" aria-current={current && currentRunId === undefined ? "page" : undefined}
              onClick={() => openThread(thread)} onDoubleClick={() => { if (renameRefused === null) setEditing(true); }} title={renameRefused === null ? `${name} (double-click to rename)` : name} data-testid="thread-open">
              <span className="thread-label">{props.labelled?.label ?? name}</span>
              {props.labelled !== undefined && props.labelled.when !== "" && <span className="thread-when" data-testid="thread-when">{props.labelled.when}</span>}
              {showEntry && thread.entryId !== null && <span className="thread-entry">{thread.entryId}</span>}
            </button>
          )}
        <div className="thread-menu-wrap">
          <button ref={more} type="button" className="icon-button" aria-haspopup="menu" aria-expanded={menu} aria-label={`More for ${name}`}
            onClick={() => { setCopyResult(undefined); setMenu((value) => !value); }} data-testid="thread-menu">
            <span aria-hidden="true">⋯</span>
          </button>
          {menu && (
            <Menu close={() => setMenu(false)} back={more} capAbove items={[
              { label: "Rename", testId: "thread-rename", refused: renameRefused, act: () => setEditing(true) },
              { label: "Metadata", testId: "thread-metadata-open", act: () => setShowMetadata(true) },
              { label: "Copy", testId: "thread-copy", unavailable: props.copyUnavailable, act: () => props.copy(thread) },
              { label: "Copy link to this chat", testId: "thread-copy-link", act: () => { void copyLink(); } },
              ...(props.saveFile === undefined ? [] : [{ label: "Save as a file", testId: "thread-save-file", unavailable: props.saveUnavailable, act: () => props.saveFile!(thread) }]),
              { label: "Delete…", testId: "thread-delete", refused: deleteRefused, act: () => props.askDelete(thread) }
            ]} />
          )}
        </div>
      </div>
      {showMetadata && (
        <Suspense fallback={null}><ThreadMetadata thread={thread} refused={renameRefused} save={(metadata) => props.saveMetadata(thread, metadata)} close={() => { setShowMetadata(false); more.current?.focus(); }} /></Suspense>
      )}
      {feedback !== undefined && (
        <div className="thread-link-feedback" role="status">
          {feedback.copied ? "Link copied" : (
            <label>Copy link by hand
              <input type="text" readOnly autoFocus aria-label="Link to this chat" data-testid="thread-link-fallback"
                value={feedback.link} onFocus={(event) => event.currentTarget.select()} />
            </label>
          )}
        </div>
      )}
      {/* The mark has a line of its own under the name, so a long word (Waiting for you) never cuts the name short. */}
      {(look !== undefined || runs.length > 1) && (
        <div className="thread-sub">
          {look !== undefined && <span className="thread-status" data-testid="thread-status" data-subagents-running={turns.total || undefined}>
            {(look.word === "Failed" || runs.at(-1)?.status === "refused") && runs.length > 0 ? <RunMark runId={shown.decidingRunId ?? runs.at(-1)!.id} status={look.word === "Failed" ? "failed" : "refused"} /> : <StatusMark look={subagentsRunningLook(look, turns.total)} compact />}</span>}
          <BranchCount runs={runs} />
        </div>
      )}
      {props.shownField !== undefined && Object.hasOwn(thread, "extracted") && thread.extracted !== undefined && Object.hasOwn(thread.extracted, "shown") && (
        <ShownField path={props.shownField} value={thread.extracted.shown!} />
      )}
      {open && (
        <ol className="thread-runs" aria-label={`Turns of ${name}`}>
          {runs.length === 0 && <li className="quiet thread-empty">No turns yet. Send a message to start one.</li>}
          {railTurnRows(runs).map((run) => {
            // A fork's row and its title say the one name its record gives it (EditedAt.tsx), never the bare kind beside it.
            const item = (forkName: string | undefined) => (
              <li key={run.id} style={{ paddingInlineStart: `${Math.min(run.depth, 4) * 14}px` }}>
                <button type="button" className="thread-run" aria-current={run.id === currentRunId ? "page" : undefined}
                  onClick={() => openRun(thread, run.id)} data-testid="thread-run" data-run-id={run.id} data-status={run.status} data-depth={run.depth}
                  data-relation={run.relation} data-parent-run-id={run.parentRunId} title={railTitle(run, forkName)}
                  data-subagents-running={turns.of(run.id) || undefined}>
                  <span className="thread-run-name">
                    <OpenRunMark open={run.id === currentRunId} />
                    {relationMark(run.relation) !== undefined && (
                      <span className="run-tree-relation" aria-label={relationMark(run.relation)!.words}>{relationMark(run.relation)!.glyph}</span>
                    )}
                    {run.rowName}
                  </span>
                  {run.status === "failed" || run.status === "refused" ? <RunMark runId={run.id} status={run.status} /> : <StatusMark look={subagentsRunningLook(withAskWords(runStatusLook(run.status), turns.asksOf(run.id)), turns.of(run.id))} compact />}
                </button>
                {forkName !== undefined && <ForkEditWords name={forkName} />}
              </li>
            );
            return run.relation === "fork" ? <ForkName key={run.id} runId={run.id} parentNumber={run.parentNumber}
              parentOnThread={runs.some((other) => other.id === run.parentRunId)}>{item}</ForkName> : item(undefined);
          })}
        </ol>
      )}
    </li>
  );
}

function ShownField({ path, value }: { readonly path: string; readonly value: unknown }): ReactElement {
  const text = typeof value === "string" ? value : value === null ? "not set" : JSON.stringify(value);
  const line = `${path}: ${text}`;
  return <div className="thread-field" data-testid="thread-field" title={line}>{line}</div>;
}

function RenameField({ name, done }: { readonly name: string; readonly done: (next: string | undefined) => void }): ReactElement {
  const field = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const finish = (next: string | undefined) => { if (!finished.current) { finished.current = true; done(next); } };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") { event.preventDefault(); finish(event.currentTarget.value); }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); finish(undefined); }
  };
  return (
    <input ref={field} className="thread-rename" defaultValue={name} aria-label="Chat name" aria-required={true} maxLength={200}
      placeholder="Chat name (required)" title="Chat name (required)"
      onKeyDown={onKeyDown} onBlur={(event) => finish(event.currentTarget.value)} data-testid="thread-rename-field" />
  );
}
