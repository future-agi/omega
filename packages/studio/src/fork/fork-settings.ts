// Rerun from a step with other settings: one concern. A fork or replay request that names `preset` (a setting's
// version, or null for the agents as written) runs its new run with that setting instead of the one the run it came
// from had. The metadata the server wrote for the parent's setting (`studioPreset`, an experiment's tag, the node
// fields of an entry that declares them) is left out (presets/rerun.ts), the named setting is resolved against the
// entry as it is now (presets/resolve.ts, the same check a run start makes), and its keys are laid over what is kept,
// so the decisions core carries over stay. The plan then says which agent nodes run again with settings other than
// the ones they had: the server is the referee of what changes, before any model is called.

import type { AgentWorkflowRunInput, JsonObject, WorkflowForkPlan } from "@omega/core";
import {
  stableJson, STUDIO_CONTEXT_METADATA_KEY, STUDIO_SUBAGENT_MODEL_METADATA_KEY, studioPresetRunOf, type StudioForkSettings, type StudioPresetAgentOverride, type StudioPresetRef, type StudioRunPreset
} from "@omega/studio-protocol";
import { frozenStudioModel } from "../presets/apply.js";
import { studioPresetOptions } from "../presets/options.js";
import { studioRerunPreset } from "../presets/rerun.js";
import { withStudioPreset } from "../presets/resolve.js";
import type { StudioPresetDecision } from "../presets/decision.js";
import type { StudioServerState } from "../routes/route.js";

export interface StudioForkWithSettings {
  readonly input: AgentWorkflowRunInput;
  readonly settings: StudioForkSettings;
}

/** The fork's input under `preset`, and what that changes for the nodes that run again. Throws the preset's refusals. */
export function studioForkSettings(
  state: StudioServerState, entryId: string, core: WorkflowForkPlan, preset: StudioPresetRef | null, scope?: Readonly<Record<string, string>>,
  decisions?: readonly StudioPresetDecision[]
): StudioForkWithSettings {
  const before = core.input.metadata;
  const { metadata: kept } = studioRerunPreset(state, entryId, before);
  if (kept !== undefined) delete (kept as Record<string, unknown>).studioModel;
  // A fork's run is admitted without the parent's subagent model: only a run request's own fields freeze one.
  if (kept !== undefined) delete (kept as Record<string, unknown>)[STUDIO_SUBAGENT_MODEL_METADATA_KEY];
  // A context the parent's own setting gave it goes with that setting (a request's own context stays).
  const was = studioPresetRunOf(before);
  const wasPreset = was === undefined ? undefined : state.devStore.presets.get(was.id);
  // The parent's context comes from the preset it ran with, not from another preset that only has its id now.
  const oldContext = was === undefined || wasPreset === undefined || (was.incarnation !== undefined && was.incarnation !== wasPreset.incarnation) ? undefined : wasPreset.versions.find((item) => item.version === was.version)?.config.context;
  if (kept !== undefined && oldContext !== undefined && stableJson(kept[STUDIO_CONTEXT_METADATA_KEY]) === stableJson(oldContext)) {
    delete (kept as Record<string, unknown>)[STUDIO_CONTEXT_METADATA_KEY];
  }
  // The named setting passes the same decision a run start does (presets/decision.ts): a hidden one is an unknown id.
  const resolved = withStudioPreset(state, entryId, { input: core.input.input as never, preset }, undefined, scope, decisions).metadata ?? {};
  const metadata = { ...(kept ?? {}), ...resolved } as JsonObject;
  const now = studioPresetRunOf(metadata);
  const entry = state.entries.get(entryId);
  const agents = entry?.body === undefined ? [] : studioPresetOptions(entry, entry.body).agents;
  const willRun = new Set(core.willRun);
  const changedNodeIds = agents
    .filter((agent) => willRun.has(agent.nodeId) && !sameSettings(
      effectiveSettings(was?.agents[agent.agentId], before, agent), effectiveSettings(now?.agents[agent.agentId], metadata, agent)))
    .map((agent) => agent.nodeId);
  const { metadata: _parent, ...rest } = core.input;
  const input: AgentWorkflowRunInput = Object.keys(metadata).length === 0 ? rest : { ...rest, metadata };
  return { input, settings: { preset: runPreset(now), was: runPreset(was), changedNodeIds } };
}

function runPreset(value: ReturnType<typeof studioPresetRunOf>): StudioRunPreset | null {
  return value === undefined ? null : { id: value.id, name: value.name, version: value.version };
}

function effectiveSettings(settings: StudioPresetAgentOverride | undefined, metadata: JsonObject | undefined,
  agent: { readonly agentId: string; readonly model: string }): StudioPresetAgentOverride {
  const selection = frozenStudioModel(metadata);
  const model = selection !== undefined && selection.agentId === agent.agentId ? selection.effective : settings?.model ?? agent.model;
  return { ...settings, model };
}

function sameSettings(a: StudioPresetAgentOverride | undefined, b: StudioPresetAgentOverride | undefined): boolean {
  const norm = (value: StudioPresetAgentOverride | undefined) => JSON.stringify(Object.entries(value ?? {}).filter(([, item]) => item !== undefined)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return norm(a) === norm(b);
}
