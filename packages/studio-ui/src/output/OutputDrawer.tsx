// ⋯ > Program output: what the project printed (console.log, print, an error's trace), beside the run. Two pipes do not say
// which run printed a line, so a line is placed by time, and the drawer says so. It only reads. Save writes what is shown
// to a file on this machine; Studio itself keeps the lines in memory until it stops.
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { ownsModalFocus } from "../app/modal-stack.js";
import type { DrawerProps } from "../app/registry.js";
import { Icon } from "../icons/icons.js";
import {
  clock,
  gapWords,
  outputText,
  rowsWhile,
  rowsWith,
  type OutputRow,
} from "./output-lines.js";
import { useProgramOutput } from "./useProgramOutput.js";
import "../receipts/receipts.css";
import "./output.css";

export function OutputDrawer({ close, runId }: DrawerProps): ReactElement {
  const { rows, state, problem, retry } = useProgramOutput();
  const [all, setAll] = useState(runId === undefined);
  const [find, setFind] = useState("");
  const drawer = useRef<HTMLElement>(null),
    list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    // Escape is the top sheet's: not one already handled, nor one pressed while a shown modal is over the drawer.
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && ownsModalFocus(drawer.current))
        close();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close]);
  const everything = all || runId === undefined;
  const chosen = useMemo(
    () => (everything ? rows : rowsWhile(rows, runId)),
    [rows, everything, runId],
  );
  const shown = useMemo(() => rowsWith(chosen, find), [chosen, find]);
  // The list follows the newest line while its end is in sight; a person who scrolled up stays where they are.
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current && list.current !== null) list.current.scrollTop = list.current.scrollHeight;
  }, [shown]);
  const several = shown.some((row) => row.kind === "line" && row.runs.length > 1);
  const save = () => {
    const url = URL.createObjectURL(new Blob([outputText(shown)], { type: "text/plain" })),
      link = document.createElement("a");
    link.href = url;
    link.download = "program-output.txt";
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };
  return (
    <section
      ref={drawer}
      className="drawer output-drawer"
      role="dialog"
      aria-label="Program output"
      data-testid="output-drawer"
      data-state={state}
    >
      <header className="drawer-head">
        <h2 className="panel-title">Program output</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close the program output"
          onClick={close}
          data-testid="output-close"
        >
          <Icon name="cross" />
        </button>
      </header>
      <div className="output-note">
        <p className="muted">
          What your project printed, by time.
          {several &&
            " Several runs were going at once here: a marked line can come from any of them."}
        </p>
        <button
          type="button"
          className="text-button"
          disabled={shown.length === 0}
          onClick={save}
          title="Save these lines as a text file"
          data-testid="output-save"
        >
          Save
        </button>
      </div>
      <div className="output-tools">
        {runId !== undefined && (
          <div className="output-choice" role="group" aria-label="Which lines">
            <button
              type="button"
              aria-pressed={!everything}
              onClick={() => setAll(false)}
              data-testid="output-turn"
            >
              While this turn ran
            </button>
            <button
              type="button"
              aria-pressed={everything}
              onClick={() => setAll(true)}
              data-testid="output-all"
            >
              Everything
            </button>
          </div>
        )}
        <input
          type="search"
          className="output-find"
          placeholder="Find"
          aria-label="Find in the output"
          value={find}
          data-testid="output-find"
          onChange={(event) => setFind(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && find !== "") {
              event.preventDefault();
              event.stopPropagation();
              setFind("");
            }
          }}
        />
      </div>
      {state === "failed" && (
        <p className="problem output-line-note" role="alert">
          Couldn't read the program output: {problem}{" "}
          <button type="button" className="link-button" onClick={retry}>
            Try again
          </button>
        </p>
      )}
      {shown.length === 0 && state !== "failed" ? (
        <p className="muted output-line-note" role="status" data-testid="output-empty">
          {emptyWords(state, chosen.length > 0, everything, rows.length > 0)}
        </p>
      ) : (
        <ol
          ref={list}
          className="output-list"
          tabIndex={0}
          aria-label="Lines"
          data-testid="output-list"
          onScroll={(event) => {
            const box = event.currentTarget;
            atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
          }}
        >
          {shown.map((row) => (
            <OutputLine key={`${row.kind}-${row.id}`} row={row} />
          ))}
        </ol>
      )}
    </section>
  );
}

function emptyWords(
  state: "reading" | "live",
  filtered: boolean,
  everything: boolean,
  any: boolean,
): string {
  if (state === "reading") return "Reading what your project printed…";
  if (filtered) return "No line has these words.";
  if (everything) return "Your project has printed nothing yet.";
  return any
    ? "Nothing was printed while this turn ran, or it is no longer kept. Everything shows the other lines."
    : "Nothing was printed while this turn ran, or it is no longer kept.";
}

/** Its row never changes, so a new line draws itself and none of the others again. */
const OutputLine = memo(function OutputLine({ row }: { readonly row: OutputRow }): ReactElement {
  if (row.kind === "gap")
    return (
      <li className="output-gap" data-testid="output-gap">
        {gapWords(row.lines)}
      </li>
    );
  return (
    <li className="output-row" data-problem={row.problem} data-testid="output-row">
      <time className="output-time" dateTime={row.at}>
        {clock(row.at)}
      </time>
      {row.problem && (
        <span className="output-err" title="Printed as an error (stderr)">
          err
        </span>
      )}
      {row.runs.length > 1 && (
        <span className="output-several" title="Several runs were going when this line came">
          {row.runs.length} runs
        </span>
      )}
      <span className="output-text">
        {row.text === "" ? "\u00a0" : row.text}
        {row.cut && <span className="muted"> … the rest of this line was not kept</span>}
      </span>
    </li>
  );
});
