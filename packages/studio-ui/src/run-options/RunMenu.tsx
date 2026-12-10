// The run bar's ⋯ menu (UX spec §0 rule 6): advanced things one click away and never on screen. Its items come
// from the registry, plus the local copy-link action; one that does not apply to the run is absent. The
// drawers it opens are drawn by the page (app/run-drawer.tsx); clipboard feedback stays beside this menu.

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { MenuContext, MenuItemRegistration } from "../app/registry.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { runLink, runLinkMenuItem, threadIdle } from "./menu-items.js";
import "./run-options.css";

export interface RunMenuProps { readonly items: readonly MenuItemRegistration[]; readonly context: MenuContext }

export function RunMenu(props: RunMenuProps): ReactElement | null {
  // Adding the run to a review queue is off for a caller whose list refuses it (caller-may.ts), with the one reason in its row.
  return <RunMenuFor {...props} queueRefused={useCallerRefusal("queues:add")} />;
}

/**
 * The menu with the caller's queue refusal already read: a page that holds the connection (the task tree and society
 * screens) passes `refusedReason(connection.info, "queues:add")`, the same reason RunMenu reads.
 */
export function RunMenuFor({ items, context, queueRefused }: RunMenuProps & { readonly queueRefused: string | null }): ReactElement | null {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [copyResult, setCopyResult] = useState<{ readonly link: string; readonly copied: boolean } | undefined>();
  const run = context.run;
  const { project } = useProject();
  const thread = project.threads[run?.view?.threadId ?? ""];
  const lastRunId = thread?.lastRunId, idle = threadIdle(thread?.lastRunStatus);
  const entryId = run?.view?.entryId;
  const link = run !== undefined && typeof entryId === "string" && entryId !== "" && typeof window !== "undefined"
    ? runLink(window.location, entryId, run.runId) : undefined;
  const feedback = copyResult?.link === link ? copyResult : undefined;
  const copy = async () => {
    if (link === undefined) return;
    setCopyResult(undefined);
    try {
      await navigator.clipboard.writeText(link);
      setCopyResult({ link, copied: true });
    } catch {
      setCopyResult({ link, copied: false });
    }
  };
  const available = [...items, runLinkMenuItem(() => { void copy(); })].filter((item) => item.available(run, lastRunId, idle));
  useEffect(() => {
    if (!open && feedback === undefined) return;
    const outside = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) { setOpen(false); setCopyResult(undefined); }
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open, feedback]);
  if (available.length === 0) return null;
  return (
    <div className="run-menu" ref={root} onKeyDown={(event) => { if (event.key === "Escape") { setOpen(false); setCopyResult(undefined); } }}>
      <button ref={trigger} type="button" className="icon-button" aria-label="More" title="More" aria-haspopup="menu" aria-expanded={open} data-testid="run-menu"
        onClick={() => { setCopyResult(undefined); setOpen((value) => !value); }}>
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <ul className="run-menu-list" role="menu">
          {available.map((item) => {
            // The one refusal look the turn and step menus use (theme/studio.css menu-refused): aria-disabled so it keeps focus, its
            // reason a line of its own inside its row; a click on it selects nothing and leaves the menu open with the reason in view.
            const reason = item.id === "add-to-queue" ? queueRefused : null;
            const testId = `run-menu-${item.id}`;
            return (
              <li key={item.id} role="none">
                <button type="button" role="menuitem" className={reason === null ? "run-menu-item" : "run-menu-item menu-refused"} data-testid={testId}
                  {...(reason === null ? {} : { "aria-disabled": true, title: reason, "aria-describedby": `${testId}-why` })}
                  {...(item.key === undefined ? {} : { "aria-keyshortcuts": item.key })}
                  onClick={() => {
                    if (reason !== null) return;
                    setOpen(false);
                    trigger.current?.focus({ preventScroll: true });
                    item.select(context);
                  }}>
                  {item.label}{item.key !== undefined && <> <kbd aria-hidden="true">{item.key}</kbd></>}
                  <RefusedNote reason={reason} id={`${testId}-why`} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {feedback !== undefined && (
        <div className="run-link-feedback" role="status">
          {feedback.copied ? "Link copied" : (
            <label>Copy link by hand
              <input type="text" readOnly autoFocus value={feedback.link} onFocus={(event) => event.currentTarget.select()} />
            </label>
          )}
        </div>
      )}
    </div>
  );
}

/** The items a page offers: where nothing can run, only those that show something and start nothing. */
export function runMenuItems(items: readonly MenuItemRegistration[], readOnly: boolean): readonly MenuItemRegistration[] {
  return readOnly ? items.filter((item) => item.viewOnly === true) : items;
}
