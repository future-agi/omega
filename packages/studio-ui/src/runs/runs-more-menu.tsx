// The fields behind "More filters" (RunsMoreFilters.tsx), a chunk of their own: nobody loads them who does not open them.
import type { ReactElement } from "react";
import { ChunkRetry, chunkLine } from "../app/chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "../app/lazy-chunk.js";
import type { RunsFilter } from "../router/routes.js";
import { MORE_FILTERS_ID, RunsLine } from "./runs-frame.js";

export interface RunsMoreFiltersProps {
  readonly filter: RunsFilter;
  readonly choose: (change: Partial<RunsFilter>) => void;
}

const Shell = ({ failed, retry }: ChunkShellState): ReactElement => (
  <div id={MORE_FILTERS_ID}>
    <RunsLine text={chunkLine("The filters", "Loading filters…", failed, retry)} />
    <ChunkRetry retry={retry} />
  </div>
);

export const RunsMoreFilters = lazyChunk<RunsMoreFiltersProps>(
  (retry) =>
    importChunk(retry, "runsmorefilters", () => import("./RunsMoreFilters.js")).then(
      (module) => module.RunsMoreFilters,
    ),
  { label: "Filters", whenShown: true, Shell },
);
