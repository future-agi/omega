// The Tests sheet (LangGraph's datasets and experiments, local; STUDIO-10X §6.15): this agent's tests on the left
// (each a JSON Lines file beside the dev store: the ones kept from this agent and the ones written by hand, never
// another agent's), the chosen one on the right with its tests, the form that runs them and the earlier test runs.
// It names the agent by its name, never its id (§4). It takes focus, gives it back when closed, and Esc closes it
// wherever focus is. Where nothing can be started (an agent that cannot run here) it reads and
// compares only: the tests, the earlier test runs, their results and Compare (P10: Compare works at 390, stacked).

import { useEffect, useRef, useState, type ReactElement } from "react";
import { STUDIO_DATASET_NAME_PATTERN, type StudioGraphDocument } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { AddDatasetExample } from "./AddDatasetExample.js";
import { DatasetView } from "./DatasetView.js";
import { ImportRows } from "./ImportRows.js";
import { agentDatasets, NAME_PROBLEM, newSetName } from "./test-words.js";
import { useDatasetList } from "./useDatasets.js";
import "./datasets.css";

export interface DatasetsSheetProps {
  readonly entryId: string;
  /** The agent's name ("Support"); absent: "this agent". */
  readonly agent?: string | undefined;
  /** The agent's map: each test names the step it was kept from, and a check names steps, by their names. */
  readonly graph?: StudioGraphDocument | undefined;
  /** Open on this experiment's results (its dataset chosen). */
  readonly experiment?: { readonly id: string; readonly dataset: string } | undefined;
  readonly close: () => void;
  /** Nothing can be started or changed from here, and why (one sentence): no run form, no Remove. */
  readonly readOnly?: string | undefined;
}

export function DatasetsSheet({ entryId, agent, graph, experiment, close, readOnly }: DatasetsSheetProps): ReactElement {
  const list = useDatasetList();
  const [chosen, setChosen] = useState<string | undefined>(experiment?.dataset);
  const [experimentId, setExperimentId] = useState<string | undefined>(experiment?.id);
  const [deleted, setDeleted] = useState<string | undefined>();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    heading.current?.focus();
    return () => previous?.focus();
  }, []);
  // Esc closes the sheet wherever focus is (a button it pressed may have gone, leaving focus on the page),
  // and nothing else: the page's own Esc (closing the side panel) does not see it.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close]);
  // The list is read again after a delete; until it is, the deleted set is left out so its view is never read again.
  const datasets = list.state === "ready" ? agentDatasets(list.value.datasets, entryId).filter((item) => item.name !== deleted) : [];
  const name = chosen !== undefined && datasets.some((item) => item.name === chosen) ? chosen : datasets[0]?.name;
  // A link to a run moves the page to it; the sheet closes so the run is what shows.
  const openRun = (href: string) => { close(); window.location.hash = href; };
  return (
    <div className="sheet-backdrop" onClick={close}>
      <div className="sheet preset-sheet datasets-sheet" role="dialog" aria-modal="true" aria-labelledby="datasets-sheet-title" data-testid="datasets-sheet"
        onClick={(event) => event.stopPropagation()}>
        <header className="preset-sheet-head">
          <div>
            <h2 id="datasets-sheet-title" className="sheet-title" tabIndex={-1} ref={heading}>Tests</h2>
            <p className="sheet-text" data-testid="tests-about">
              Tests kept from your chats with {agent ?? "this agent"}, as files in this project.{" "}
              {readOnly !== undefined ? `Read them and compare their test runs here. ${readOnly}`
                : `Run them to send each one to ${agent ?? "it"} again and check every answer.`}
            </p>
          </div>
          <button type="button" className="icon-button" aria-label="Close tests" onClick={close} data-testid="datasets-sheet-close">
            <Icon name="cross" />
          </button>
        </header>
        {deleted !== undefined && <p className="quiet" role="status" data-testid="dataset-deleted">Deleted {deleted}</p>}
        {list.state === "loading" && <p className="muted">Loading…</p>}
        {list.state === "failed" && <p className="problem" role="alert">{list.message}</p>}
        {list.state === "ready" && (datasets.length === 0
          ? readOnly === undefined ? <FirstTests entryId={entryId} /> : <p className="muted" data-testid="tests-empty">No tests yet.</p>
          : (
            <div className="preset-sheet-body">
              <ul className="preset-list" aria-label="Tests">
                {datasets.map((item) => (
                  <li key={item.name}>
                    <button type="button" className="preset-row" aria-pressed={item.name === name} data-testid="dataset-choice" data-dataset={item.name}
                      onClick={() => { setChosen(item.name); setExperimentId(undefined); setDeleted(undefined); }}>
                      <span className="preset-row-name">{item.name}</span>
                      <span className="quiet preset-row-detail">{item.rows} {item.rows === 1 ? "test" : "tests"}</span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="preset-main">
                {name !== undefined && (
                  <DatasetView key={name} entryId={entryId} graph={graph} name={name} experimentId={experimentId} chooseExperiment={setExperimentId} openRun={openRun}
                    readOnly={readOnly !== undefined}
                    onDeleted={(gone) => { setChosen(undefined); setExperimentId(undefined); setDeleted(gone); }} />
                )}
              </div>
            </div>
          ))}
      </div>
    </div>
  );
}

/** An agent without tests: its first ones are kept from a turn, or written or imported here. The set is made with its first test. */
function FirstTests({ entryId }: { readonly entryId: string }): ReactElement {
  const [name, setName] = useState(() => newSetName(entryId));
  const valid = STUDIO_DATASET_NAME_PATTERN.test(name);
  return (
    <section className="dataset-view" data-testid="tests-first">
      <p className="muted" data-testid="tests-empty">No tests yet. Open a step of a turn and choose Keep as a test, or add the first ones here.</p>
      <div className="preset-field">
        <label className="field-label" htmlFor="tests-first-name">Name of the test set</label>
        <input id="tests-first-name" className="filter" spellCheck={false} data-testid="tests-first-name" value={name} aria-invalid={!valid}
          onChange={(event) => setName(event.target.value.trim())} />
      </div>
      {valid
        ? <><ImportRows name={name} /><AddDatasetExample name={name} /></>
        : <p className="form-problem">{NAME_PROBLEM}</p>}
    </section>
  );
}
