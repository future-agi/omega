// The run a fork, replay or copy came from, named the same way on every surface (the run bar's lineage note, the
// Calls tab, the node's foot, the trace): its place on the thread from the project store, which every view reads.

import { useProject } from "../changes/ProjectProvider.js";
import type { RunModel } from "../run/run-model.js";
import { parentRunOf, type ParentRun } from "./lineage.js";

export function useParentRun(run: Pick<RunModel, "view"> | undefined): ParentRun | undefined {
  const { project } = useProject();
  return parentRunOf(run?.view, project.threads);
}
