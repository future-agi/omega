// A resume keeps the configuration its run started with: one concern. Every resume (an approval or a wait
// answer) goes through resume-input.ts, which lets a client add unrelated metadata and deep-merges objects.
// A run's preset, context and node values are not unrelated: they decided how the run runs. So a resume
// request cannot carry `metadata.studioPreset` at all (only the server writes it, at run start), and can
// carry `metadata.context` or `metadata.configurable` only as exactly what the run started with (a client
// resending the run's metadata). Adding one the run did not have, or a key inside one, is refused: a deep
// merge would otherwise let a resume add, say, instructions to an agent the preset left as written.
// An experiment's `metadata.studioExperiment` is refused like `studioPreset`: only its runner writes it.

import type { JsonObject } from "@omega/core";
import {
  stableJson, StudioProtocolError, STUDIO_CONFIGURABLE_METADATA_KEY, STUDIO_CONTEXT_METADATA_KEY, STUDIO_PRESET_METADATA_KEY,
  STUDIO_EXPERIMENT_METADATA_KEY, STUDIO_REASONING_EFFORT_METADATA_KEY, STUDIO_SUBAGENT_MODEL_METADATA_KEY, STUDIO_TEAM_METADATA_KEY
} from "@omega/studio-protocol";

const KEPT_KEYS = [STUDIO_CONTEXT_METADATA_KEY, STUDIO_CONFIGURABLE_METADATA_KEY] as const;

/** Throws when a resume's own metadata (`extra`) would change the run's preset, context or node values. */
export function assertStudioResumeKeepsPreset(original: JsonObject | undefined, extra: JsonObject): void {
  if (Object.hasOwn(extra, "studioModel")) {
    throw new StudioProtocolError("invalid_run", "metadata.studioModel is written by the server; a resume keeps its original model", 400,
      { field: "metadata.studioModel", reserved: true });
  }
  if (Object.hasOwn(extra, STUDIO_SUBAGENT_MODEL_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run",
      `metadata.${STUDIO_SUBAGENT_MODEL_METADATA_KEY} is written by the server; a resume keeps the subagent model its run started with`, 400,
      { field: `metadata.${STUDIO_SUBAGENT_MODEL_METADATA_KEY}`, reserved: true });
  }
  if (Object.hasOwn(extra, STUDIO_TEAM_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run",
      `metadata.${STUDIO_TEAM_METADATA_KEY} is written by the server; a resume keeps the team its run started with`, 400,
      { field: `metadata.${STUDIO_TEAM_METADATA_KEY}`, reserved: true });
  }
  // The run's reasoning effort is the server's to write; a resume may repeat it as the run started with, not change it.
  if (Object.hasOwn(extra, STUDIO_REASONING_EFFORT_METADATA_KEY)
    && (original === undefined || !Object.hasOwn(original, STUDIO_REASONING_EFFORT_METADATA_KEY)
      || original[STUDIO_REASONING_EFFORT_METADATA_KEY] !== extra[STUDIO_REASONING_EFFORT_METADATA_KEY])) {
    throw new StudioProtocolError("invalid_run",
      `metadata.${STUDIO_REASONING_EFFORT_METADATA_KEY} is written by the server; a resume keeps the reasoning effort its run started with`, 400,
      { field: `metadata.${STUDIO_REASONING_EFFORT_METADATA_KEY}`, reserved: true });
  }
  if (Object.hasOwn(extra, STUDIO_PRESET_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run",
      `metadata.${STUDIO_PRESET_METADATA_KEY} is written by the server; a resume keeps the preset its run started with`, 400,
      { field: `metadata.${STUDIO_PRESET_METADATA_KEY}`, reserved: true });
  }
  if (Object.hasOwn(extra, STUDIO_EXPERIMENT_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run",
      `metadata.${STUDIO_EXPERIMENT_METADATA_KEY} is written by the server; a resume cannot make a run an experiment's row`, 400,
      { field: `metadata.${STUDIO_EXPERIMENT_METADATA_KEY}`, reserved: true });
  }
  for (const key of KEPT_KEYS) {
    if (!Object.hasOwn(extra, key)) continue;
    const before = original === undefined || !Object.hasOwn(original, key) ? undefined : original[key];
    if (before !== undefined && stableJson(before) === stableJson(extra[key])) continue;
    throw new StudioProtocolError("invalid_run",
      `Resume cannot ${before === undefined ? "add" : "change"} metadata.${key}: a resume keeps the ${key} its run started with`, 409,
      { field: `metadata.${key}` });
  }
}
