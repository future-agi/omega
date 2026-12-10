// Putting the team on the entry's app before a run: one concern, done in the process that holds the entry's code (the worker
// under `omega serve`; the parent's fixture there only forwards the run and its `metadata.studioTeam` travels with it). Each
// agent id the run names whose registered spec waits (`askPolicy.from` is "none") is registered again as a copy that takes
// asks from the workspace. Registering an id replaces the agent, so doing it on every run is idempotent; an agent whose code
// policy is not "none" is left as the code wrote it, and an id the app does not know is skipped.

import type { AgentSpec, JsonObject } from "@omega/core";
import { STUDIO_TEAM_METADATA_KEY } from "@omega/studio-protocol";
import type { StudioWorkflowFixture } from "../server.js";
import { markTeamRegistered, specWaitsForTeam } from "./carried.js";

interface TeamApp {
  readonly getAgent?: (id: string) => AgentSpec;
  readonly registerAgent?: (spec: AgentSpec) => unknown;
}

/** The agent ids a run's metadata says are on the entry's team: own string elements of `metadata.studioTeam`. */
export function studioTeamOf(metadata: JsonObject | undefined): readonly string[] {
  if (metadata === undefined || !Object.hasOwn(metadata, STUDIO_TEAM_METADATA_KEY)) return [];
  const value = metadata[STUDIO_TEAM_METADATA_KEY];
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

/** Registers the run's team members on the fixture's app; returns the ids it changed. */
export function registerStudioTeam(fixture: StudioWorkflowFixture, metadata: JsonObject | undefined): string[] {
  const app = fixture.app as TeamApp | undefined;
  if (typeof app?.getAgent !== "function" || typeof app.registerAgent !== "function") return [];
  const registered: string[] = [];
  for (const id of studioTeamOf(metadata)) {
    let spec: AgentSpec;
    try { spec = app.getAgent(id); } catch { continue; }
    if (!specWaitsForTeam(spec)) continue;
    const copy: AgentSpec = { ...spec, askPolicy: { from: "workspace" } };
    app.registerAgent(copy);
    markTeamRegistered(copy);
    try { markTeamRegistered(app.getAgent(id)); } catch { /* the app keeps no spec under the id */ }
    registered.push(id);
  }
  return registered;
}
