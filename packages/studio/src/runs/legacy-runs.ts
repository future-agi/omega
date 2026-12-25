// Read-only access to the runs an older `omega dev` kept in .omega/studio-runs.json: one concern. They are
// listed and served like any run, and this module never writes that file. Acting on one (resume, Continue)
// first copies its record into the dev store, which is where the run carries on.

import { existsSync } from "node:fs";
import path from "node:path";
import { FileWorkflowRunStore, type WorkflowRunRecord, type WorkflowRunStore } from "@omega/core";
import { withoutFolder } from "../file-error.js";

/** Where the legacy file was, relative to the project directory. */
export const LEGACY_STUDIO_RUNS_PATH = path.join(".omega", "studio-runs.json");

export class LegacyStudioRuns {
  private readonly file: FileWorkflowRunStore;

  constructor(readonly location: string) {
    // FileWorkflowRunStore.get/list only read the file; save/saveIf are never reachable from here.
    this.file = new FileWorkflowRunStore(location);
  }

  /** The legacy file at `location`, or undefined when there is none. */
  static find(location: string): LegacyStudioRuns | undefined {
    return existsSync(location) ? new LegacyStudioRuns(location) : undefined;
  }

  get(id: string): Promise<WorkflowRunRecord | undefined> {
    return withoutFolder(this.location, () => this.file.get(id));
  }

  list(): Promise<WorkflowRunRecord[]> {
    return withoutFolder(this.location, () => this.file.list());
  }
}

/** Copies a legacy run into `runs` when only the legacy file has it, so it can be resumed there. */
export async function importLegacyRun(runs: WorkflowRunStore, legacy: LegacyStudioRuns | undefined, id: string): Promise<void> {
  if (legacy === undefined || await runs.get(id) !== undefined) return;
  const record = await legacy.get(id);
  if (record === undefined) return;
  const copy = {
    workflow: record.workflow,
    input: record.input,
    run: record.run,
    streamEvents: record.streamEvents,
    createdAt: record.createdAt,
    metadata: { ...(record.metadata ?? {}), importedFrom: "legacy-studio-runs-json" }
  };
  // Insert only if still absent: an unconditional save could erase a claim a concurrent importer just took.
  if (typeof runs.saveIf === "function") await runs.saveIf(id, (current) => current === undefined ? copy : undefined);
  else await runs.save(copy);
}
