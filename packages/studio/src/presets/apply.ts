// Applying a preset where the agents live: one concern. A preset run's `metadata.studioPreset` says, per
// agent id, which settings it runs with; here each named agent's own spec (from the entry's workflow, the
// module's agents or the app) is copied with those settings, and the copies are handed to the run as extra
// agents. Core resolves a node's agent by id with extra agents last, so the copy is what runs: the graph,
// the source and the app are untouched. Guardrail checks stay attached by agent id.
//
// This runs in the process that has the entry's code (the worker under `omega dev`). The parent's fixture
// there only forwards runs, carries no agents, and applies nothing: the metadata travels with the run.

import type { AgentSpec, JsonObject, OmegaAgentLike } from "@omega/core";
import { studioPresetRunOf } from "@omega/studio-protocol";
import type { StudioWorkflowApp } from "../runs/executor.js";
import type { StudioWorkflowFixture } from "../server.js";

/** The agents a preset run runs with in place of the source's; undefined when nothing changes here. */
export function studioPresetAgents(fixture: StudioWorkflowFixture, metadata: JsonObject | undefined): AgentSpec[] | undefined {
  const preset = studioPresetRunOf(metadata);
  // Keyed by an agent id from run metadata, so a null-prototype object: no id can reach Object.prototype.
  const agents = Object.assign(Object.create(null) as Record<string, NonNullable<typeof preset>["agents"][string]>, preset?.agents);
  const model = frozenStudioModel(metadata);
  if (model !== undefined) agents[model.agentId] = { ...agents[model.agentId], model: model.effective };
  const changed = Object.entries(agents).filter(([, settings]) => Object.keys(settings).length > 0);
  if (changed.length === 0) return undefined;
  const lookup = agentLookup(fixture);
  if (lookup === undefined) return undefined;
  return changed.map(([agentId, settings]) => {
    const spec = lookup(agentId);
    if (spec === undefined) {
      throw new Error(`Run settings change agent ${agentId}, which this entry does not carry`);
    }
    return {
      ...spec,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.instructions === undefined ? {} : { instructions: settings.instructions }),
      ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }),
      ...(settings.tools === undefined ? {} : { tools: [...settings.tools] })
    };
  });
}

/**
 * The run's server-frozen model selection (`metadata.studioModel`), read from own fields only: a value a polluted
 * Object.prototype carries never selects a model.
 */
export function frozenStudioModel(metadata: JsonObject | undefined): { readonly agentId: string; readonly effective: string } | undefined {
  if (metadata === undefined || !Object.hasOwn(metadata, "studioModel")) return undefined;
  const selection = metadata.studioModel;
  if (selection === null || typeof selection !== "object" || Array.isArray(selection)) return undefined;
  const agentId = Object.hasOwn(selection, "agentId") ? selection.agentId : undefined;
  const effective = Object.hasOwn(selection, "effective") ? selection.effective : undefined;
  return typeof agentId === "string" && typeof effective === "string" ? { agentId, effective } : undefined;
}

/** Finds an agent's own spec by id, or undefined when this fixture holds no agents (a forwarding one). */
function agentLookup(fixture: StudioWorkflowFixture): ((agentId: string) => AgentSpec | undefined) | undefined {
  const definition = fixture.definition as { readonly agents?: readonly OmegaAgentLike[] } | undefined;
  const carried = [...(definition?.agents ?? []), ...(fixture.runnerOptions?.agents ?? [])].map(specOf);
  const app = fixture.app as (StudioWorkflowApp & { readonly getAgent?: (id: string) => AgentSpec }) | undefined;
  const registered = typeof app?.getAgent === "function" ? app.getAgent.bind(app) : undefined;
  if (carried.length === 0 && registered === undefined) return undefined;
  return (agentId) => carried.find((spec) => spec.id === agentId) ?? safely(() => registered?.(agentId));
}

function specOf(agent: OmegaAgentLike | AgentSpec): AgentSpec {
  const candidate = agent as { readonly spec?: AgentSpec };
  return typeof candidate.spec === "object" && candidate.spec !== null ? candidate.spec : agent as AgentSpec;
}

function safely<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}
