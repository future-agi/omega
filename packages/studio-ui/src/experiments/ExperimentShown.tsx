// A chosen test run in the tests sheet (datasets/DatasetView.tsx): its results and Compare with another one of them. Its
// code is a separate chunk (app/lazy-chunk.ts), so the page's first load carries only the sheet's list.

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioDatasetRow, StudioExperiment, StudioExperimentSummary, StudioGraphDocument } from "@omega/studio-protocol/client";
import { ExperimentCompare } from "./ExperimentCompare.js";
import { ExperimentResults } from "./ExperimentResults.js";
import { useDatasetWrite } from "../datasets/useDatasets.js";

export interface ExperimentShownProps {
  readonly experiment: StudioExperiment;
  readonly others: readonly StudioExperimentSummary[];
  readonly rows: readonly StudioDatasetRow[];
  readonly openRun: (href: string) => void;
  readonly graph?: StudioGraphDocument | undefined;
}

export function ExperimentShown({ experiment, others, rows, openRun, graph }: ExperimentShownProps): ReactElement {
  return <>
    <ExperimentResults experiment={experiment} rows={rows} openRun={openRun} graph={graph} actions={<StopTests key={experiment.id} experiment={experiment} />} />
    <ExperimentCompare key={experiment.id} experiment={experiment} others={others} rows={rows} />
  </>;
}

/** A test run goes on, and costs, until its last test: this stops it. The tests that have ended keep their results. */
function StopTests({ experiment }: { readonly experiment: StudioExperiment }): ReactElement | null {
  const write = useDatasetWrite("experiments:create");
  const [stopping, setStopping] = useState(false);
  const said = useRef<HTMLParagraphElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // The sheet is still scrolled to the form's Start button, far below this one.
  useEffect(() => { button.current?.scrollIntoView?.({ block: "center" }); }, []);
  const running = experiment.status === "running", stopped = experiment.status === "cancelled";
  // The button is gone once it was pressed: the words in its place take the keyboard.
  useEffect(() => { if (stopping) said.current?.focus(); }, [stopping, running]);
  const stop = () => {
    setStopping(true);
    void write.run((api) => api.cancelExperiment(experiment.id)).then((stopped) => { if (stopped === undefined) setStopping(false); });
  };
  if (!running && !stopped) return null;
  return <>
    {stopping || stopped
      ? <p className="quiet" role="status" tabIndex={-1} ref={said} data-testid="experiment-stopping">{stopped ? "Stopped. The tests that had ended keep their results. A step that was running may still end." : "Stopping…"}</p>
      : <button type="button" className="link-button" ref={button} data-testid="experiment-stop" onClick={stop}>Stop this test run</button>}
    {write.problem !== undefined && <p className="form-problem" role="alert">{write.problem}</p>}
  </>;
}
