// Local metrics history: one JSON line per `metrics --local-docker` reading, next to the deployment's record. There is
// no daemon: a sample exists only because a command took it. The file is 0600, never a symlink, and bounded.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { LocalDeployError } from "./local-record.js";

/** The most samples kept; past it the oldest are dropped. */
export const LOCAL_METRIC_HISTORY_CAP = 10_000;
export interface LocalMetricSample { readonly at: number; readonly revision: number; readonly values: Readonly<Record<string, number | null>> }

const fileOf = (directory: string) => path.join(directory, "metrics-history.jsonl");
function refuseLink(file: string): void {
  try { if (lstatSync(file).isSymbolicLink()) throw new LocalDeployError("The metrics history file is a symbolic link."); }
  catch (error) { if (error instanceof LocalDeployError) throw error; }
}

function parse(text: string): LocalMetricSample[] {
  const samples: LocalMetricSample[] = [];
  for (const line of text.split("\n")) {
    try {
      const item: unknown = JSON.parse(line);
      if (item !== null && typeof item === "object" && Object.hasOwn(item, "at") && Object.hasOwn(item, "revision") && Object.hasOwn(item, "values")) {
        const { at, revision, values } = item as { at: unknown; revision: unknown; values: unknown };
        if (typeof at === "number" && Number.isFinite(at) && Number.isInteger(revision) && values !== null && typeof values === "object" && !Array.isArray(values)) {
          samples.push({ at, revision: revision as number, values: values as Record<string, number | null> });
        }
      }
    } catch { /* A damaged line is skipped, never fatal. */ }
  }
  return samples;
}

export function readLocalMetricHistory(directory: string): LocalMetricSample[] {
  const file = fileOf(directory);
  refuseLink(file);
  try { return parse(readFileSync(file, "utf8")); } catch { return []; }
}

/** Appends samples; when the file would hold more than the cap, rewrites it with the newest cap (0600, replaced atomically). */
export function appendLocalMetricSamples(directory: string, samples: readonly LocalMetricSample[]): void {
  const file = fileOf(directory);
  refuseLink(file);
  const kept = [...readLocalMetricHistory(directory), ...samples];
  if (kept.length > LOCAL_METRIC_HISTORY_CAP) {
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, kept.slice(-LOCAL_METRIC_HISTORY_CAP).map((sample) => JSON.stringify(sample)).join("\n") + "\n", { mode: 0o600 });
    renameSync(temporary, file);
    return;
  }
  const handle = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if (!fstatSync(handle).isFile()) throw new LocalDeployError("The metrics history file is not a regular file.");
    writeSync(handle, samples.map((sample) => JSON.stringify(sample) + "\n").join(""));
  } finally { closeSync(handle); }
}
