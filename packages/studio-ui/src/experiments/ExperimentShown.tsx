// A chosen test run in the tests sheet (datasets/DatasetView.tsx): its results and Compare with another one of them. Its
// code is a separate chunk (app/lazy-chunk.ts), so the page's first load carries only the sheet's list.

import type { ReactElement } from "react";
import type { StudioDatasetRow, StudioExperiment, StudioExperimentSummary, StudioGraphDocument } from "@omega/studio-protocol/client";
import { ExperimentCompare } from "./ExperimentCompare.js";
import { ExperimentResults } from "./ExperimentResults.js";

export interface ExperimentShownProps {
  readonly experiment: StudioExperiment;
  readonly others: readonly StudioExperimentSummary[];
  readonly rows: readonly StudioDatasetRow[];
  readonly openRun: (href: string) => void;
  readonly graph?: StudioGraphDocument | undefined;
}

export function ExperimentShown({ experiment, others, rows, openRun, graph }: ExperimentShownProps): ReactElement {
  return <>
    <ExperimentResults experiment={experiment} rows={rows} openRun={openRun} graph={graph} />
    <ExperimentCompare key={experiment.id} experiment={experiment} others={others} rows={rows} />
  </>;
}
