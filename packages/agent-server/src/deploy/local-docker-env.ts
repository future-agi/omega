// `omega deploy env list --local-docker`: a revision's recorded environment. Read-only and record-only: no Docker call
// (a container's own report would print secret values); the record holds setting values and secret NAMES.

import { LocalDeployError, readLocalRecord, revisionEnvironment, type LocalDeploymentRecord } from "./local-record.js";

/** A revision's recorded environment: setting values and secret names when `recorded`, else only the revision's identity. */
export type LocalDockerEnv =
  | { readonly name: string; readonly revision: number; readonly live: boolean; readonly recorded: true; readonly env: Readonly<Record<string, string>>; readonly secrets: readonly string[] }
  | { readonly name: string; readonly revision: number; readonly live: boolean; readonly recorded: false };

/**
 * The live revision's environment, or revision `revision`'s; undefined when the project has no such deployment. A caller that has just
 * proven a record (refuseUnprovenLiveEnvChange, under withLocalRecordLocked) hands that read over as `record` (an own field; undefined
 * when its read found no deployment), and the answer comes from it: a second read of the file could answer from a record swapped in
 * after the proof.
 */
export async function localDockerEnv(options: { readonly projectRoot: string; readonly name: string; readonly revision?: number; readonly record?: LocalDeploymentRecord | undefined }): Promise<LocalDockerEnv | undefined> {
  const record = Object.hasOwn(options, "record") ? options.record : readLocalRecord(options.projectRoot, options.name);
  if (record === undefined) return undefined;
  const wanted = Object.hasOwn(options, "revision") && options.revision !== undefined ? options.revision : record.current;
  if (wanted === null) throw new LocalDeployError(`Deployment ${options.name} has no live revision; name one with --revision.`);
  const found = record.revisions.find((item) => item.revision === wanted);
  if (found === undefined) throw new LocalDeployError(`Deployment ${options.name} has no revision ${wanted}.`);
  const environment = revisionEnvironment(found), live = wanted === record.current;
  return environment === undefined ? { name: options.name, revision: wanted, live, recorded: false }
    : { name: options.name, revision: wanted, live, recorded: true, env: environment.env, secrets: environment.secrets };
}
