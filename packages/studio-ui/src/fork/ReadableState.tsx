// A state as labelled rows (HistoryValue, the same reading as a saved point's Details), with its raw JSON behind a Raw
// button. Internal ids stay out of the first view at every depth (a step's record under `nodes.<name>` carries its run,
// session and trace ids); Raw shows the state as it came.

import { Fragment, useState, type ReactElement } from "react";
import { HistoryValue } from "../threads/HistoryValue.js";
import { isInternalField } from "../threads/history-value.js";
import "./fork-result.css";

/** Ids of the run, its session and its trace, in any spelling (run_id, runId), and the runtime's own fields. */
const RUN_IDS: ReadonlySet<string> = new Set(["runid", "sessionid", "traceid"]);
const hiddenKey = (key: string): boolean => isInternalField(key) || RUN_IDS.has(key.replace(/[_-]/g, "").toLowerCase());

/** The value as the readable view lays it out: every record in it without its hidden keys. Display only. */
function readableCopy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(readableCopy);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !hiddenKey(key)).map(([key, item]) => [key, readableCopy(item)]));
}

export function ReadableState({ value, label, testId }: { readonly value: unknown; readonly label: string; readonly testId: string }): ReactElement {
  const [raw, setRaw] = useState(false);
  const shown = readableCopy(value);
  const keys = shown !== null && typeof shown === "object" && !Array.isArray(shown) ? Object.keys(shown) : undefined;
  return <div className="readable-state" role="group" aria-label={label} data-testid={testId}>
    {keys === undefined ? <HistoryValue value={shown} label={label} /> : keys.length === 0 ? <p className="muted">Nothing is saved in the state.</p> :
      <dl className="readable-state-fields">
        {keys.map((key) => <Fragment key={key}><dt>{key}</dt><dd><HistoryValue label={key} value={(shown as Record<string, unknown>)[key]} /></dd></Fragment>)}
      </dl>}
    <button type="button" className="text-button" data-testid={`${testId}-raw`} aria-expanded={raw} onClick={() => setRaw(!raw)}>Raw</button>
    {raw && <pre className="json-field" tabIndex={0} aria-label={label}>{JSON.stringify(value, null, 2)}</pre>}
  </div>;
}
