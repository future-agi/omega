// Datasets in the run bar: a quiet "Datasets" link once the project has a dataset (none before: no
// teaser). After this page started an experiment on the entry, how far it is ("Experiment 2 of 3") takes
// its place, read again while it runs, so the page stays usable meanwhile. Either one opens the datasets
// sheet (the experiment's results, for the second).

import { Suspense, useState, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { testRunProgress } from "../experiments/stopped.js";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { StatusMark } from "../run/StatusMark.js";
// The Tests sheet loads the first time it opens, so its code stays out of the first page.
const DatasetsSheet = lazyPart("Datasets", async () => (await import("./DatasetsSheet.js")).DatasetsSheet, true);
import { agentDatasets } from "./test-words.js";
import { startedExperiment, useDatasetList, useDatasetsVersion, useExperiment } from "./useDatasets.js";
import "./datasets.css";

export interface DatasetsLinkProps {
  readonly entryId: string;
  /** The agent's name and map, for the sheet's words. */
  readonly agent?: string | undefined;
  readonly graph?: StudioGraphDocument | undefined;
  /** An agent that cannot run here: no sheet, only the progress. */
  readonly readOnly?: boolean;
  /** Only the progress of the tests this page started (the sheet itself opens from an answer's ⋯ > Tests). */
  readonly chipOnly?: boolean;
}

export function DatasetsLink({ entryId, agent, graph, readOnly = false, chipOnly = false }: DatasetsLinkProps): ReactElement | null {
  const list = useDatasetList();
  useDatasetsVersion();
  const experiment = useExperiment(startedExperiment(entryId));
  const [open, setOpen] = useState<"sheet" | "experiment" | undefined>();
  const any = list.state === "ready" && agentDatasets(list.value.datasets, entryId).length > 0;
  if ((chipOnly || !any) && experiment === undefined) return null;
  // A row whose run waits for a person needs somebody, while the others run on: the chip shows that, not a spinner.
  const waiting = experiment?.status === "running" && experiment.results.some((result) => result.status === "waiting");
  const look = experiment === undefined ? undefined : waiting ? NODE_STATUS_LOOK.waiting
    : experiment.status === "running" ? NODE_STATUS_LOOK.running : experiment.status === "completed" ? NODE_STATUS_LOOK.done
    : experiment.status === "cancelled" ? NODE_STATUS_LOOK.cancelled : NODE_STATUS_LOOK.interrupted;
  const mark = experiment === undefined ? undefined : <StatusMark look={{ ...look!, word: `Tests ${testRunProgress(experiment)}` }} compact />;
  return (
    <span className="datasets-link">
      {any && !readOnly && !chipOnly && experiment === undefined && (
        <button type="button" className="link-button" data-testid="datasets-open" onClick={() => setOpen("sheet")}>Tests</button>
      )}
      {experiment !== undefined && (
        <span className="experiment-chip" data-testid="experiment-progress" data-status={experiment.status} role="status">
          {readOnly ? mark : (
            <button type="button" className="link-button experiment-chip-button" data-testid="experiment-progress-open" title="Show the results"
              onClick={() => setOpen("experiment")}>
              {mark}
            </button>
          )}
        </span>
      )}
      {open !== undefined && (
        <Suspense fallback={null}>
          <DatasetsSheet entryId={entryId} agent={agent} graph={graph} close={() => setOpen(undefined)}
            experiment={open === "experiment" && experiment !== undefined ? { id: experiment.id, dataset: experiment.dataset } : undefined} />
        </Suspense>
      )}
    </span>
  );
}
