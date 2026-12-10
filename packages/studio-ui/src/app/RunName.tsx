// The shown branch's name for the page's crumb and tab title (app/page-title.ts runCrumb), read in its own chunk so the
// branch reads stay out of the page's initial load. Renders nothing. A fork is named by the fields its edit changed (fork-name.ts),
// the same name every other surface gives it, with each step named as the map names it (the entry's graph the page read).

import { useEffect, type ReactElement } from "react";
import { graphFor } from "../compare/step-names.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { StepNamesProvider, useEntryGraphsRead } from "../fork/StepNames.js";
import { useBranchNames } from "../fork/useBranchNames.js";
import { runCrumb } from "./page-title.js";

export interface RunNameProps {
  readonly threadId: string;
  readonly runId: string | undefined;
  /** Read the thread again when this changes (a run was added). */
  readonly refresh: string;
  readonly onName: (threadId: string, runId: string | undefined, name: string | undefined) => void;
  /** The entry shown: its graph, once the page read it, names the steps. */
  readonly entryId?: string | undefined;
}

export function RunName({ entryId, ...props }: RunNameProps): ReactElement {
  const { connection, epoch } = useConnection();
  // Read again each time the entry's view reads a graph (it lands after the crumb's first render).
  useEntryGraphsRead();
  return <StepNamesProvider graph={graphFor(connection, epoch, entryId)}><Named {...props} /></StepNamesProvider>;
}

function Named({ threadId, runId, refresh, onName }: Omit<RunNameProps, "entryId">): null {
  const name = runCrumb(useBranchNames([threadId], refresh), runId);
  useEffect(() => { onName(threadId, runId, name); }, [threadId, runId, name, onName]);
  return null;
}
