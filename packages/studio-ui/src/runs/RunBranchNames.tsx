// The Runs sheet's run names (fork/useBranchNames.ts), loaded apart from the sheet: the sheet is on the page's first
// load (a project's page shows it), the reads and the comparison of a fork with the run it came from are not. Renders
// nothing; reports each run's place and name by run id as they are read.

import { useEffect } from "react";
import { useBranchNames, type BranchPlace } from "../fork/useBranchNames.js";

export default function RunBranchNames({ threadIds, refresh, report }: {
  readonly threadIds: readonly string[]; readonly refresh: string; readonly report: (places: ReadonlyMap<string, BranchPlace>) => void;
}): null {
  const places = useBranchNames(threadIds, refresh);
  useEffect(() => { report(places); }, [places]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}
