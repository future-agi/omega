// The worker's state in the header's status position (UX spec §4.6, §5.1): "Reloading…" while a new worker
// loads changed code, and one quiet line when none runs (the project did not load, or workers kept exiting). Each is
// words in the header's flow, cut to fit, never a box over the page by itself. The line of a problem is a button: it
// opens the server's own words (the file, the line and the column) under the header, by a click, a tap or Enter. What a
// reload did ("Code reloaded") is said in the conversation, in the story's flow (ReloadLine.tsx), never over it.
// Nothing is disabled meanwhile: a run started during a reload waits for the new worker. With `--reload=defer` the reload itself
// waits for the runs that are going, and the line says so.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { modalOver } from "../app/modal-stack.js";
import { useDevState } from "./DevEvents.js";
import { changeWaitsWords, devProblemLine } from "./dev-state.js";
import "./drift.css";

export function DevStatus(): ReactElement | null {
  const state = useDevState();
  const { reloading, problem, waits } = state;
  // With `--reload=defer` nothing reloads before the runs that are going have ended.
  const deferred = waits !== undefined && waits.until === undefined ? waits.runs : undefined;
  // Kept while a new worker starts: whoever reads the reason and saves a first repair sees the next one there.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (problem === undefined) setOpen(false);
  }, [problem]);
  if (reloading)
    return (
      <span
        className="quiet dev-status"
        data-testid="dev-reloading"
        role="status"
        title={deferred === undefined ? "Reloading your code" : changeWaitsWords(deferred)}
      >
        {deferred === undefined
          ? "Reloading…"
          : `Change waits for ${deferred === 1 ? "1 run" : `${deferred} runs`}`}
      </span>
    );
  if (problem === undefined) return null;
  return (
    <DevProblem
      line={devProblemLine(state)}
      problem={problem}
      stopped={state.failure === "crashes"}
      open={open}
      setOpen={setOpen}
    />
  );
}

function DevProblem({
  line,
  problem,
  stopped,
  open,
  setOpen,
}: {
  readonly line: string;
  readonly problem: string;
  readonly stopped: boolean;
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
}): ReactElement {
  const button = useRef<HTMLButtonElement>(null);
  // Esc closes the words wherever the keyboard is: this line is drawn anew after a reload. A sheet over the page keeps its Esc.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      const place = button.current;
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (place === null || modalOver(place) !== undefined) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      place.focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, setOpen]);
  return (
    <span className="dev-problem-place" role="status">
      <button
        type="button"
        ref={button}
        className="problem dev-status dev-problem-button"
        data-testid="dev-problem"
        aria-expanded={open}
        aria-label={line}
        title={line}
        onClick={() => setOpen(!open)}
      >
        <span className="dev-problem-line">{line}</span>
        {/* On a phone there is no room for the sentence: it is the first line of what opens. */}
        <span className="dev-problem-short" aria-hidden="true">
          {stopped ? "Stopped" : "Not loaded"}
        </span>
      </button>
      {open && (
        <span className="dev-problem-reason" data-testid="dev-problem-reason">
          <span className="dev-problem-whole">{line}</span>
          <code>{problem}</code>
          {!stopped && (
            <span className="quiet">Until then the page shows the project as it last loaded.</span>
          )}
        </span>
      )}
    </span>
  );
}
