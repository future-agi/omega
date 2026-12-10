// What a recorded model call's agent ran with in its turn, and the setting the turn ran with: one concern, pure. A try
// changes only what the person changes (STUDIO-10X §6.13); everything else is what the turn ran with, so a try sent
// with nothing changed is the recorded call again. That is the recorded call's model, and the temperature and tools of
// the setting the turn ran with (its `studioPreset`, which the server wrote: what it changed per agent), else the
// agent's own. The setting itself is the one a setting made from the try starts from ("Writer as tried" keeps the rest
// of "Alt writer" and changes only what was tried): its version's configuration while that version is kept (versions
// are immutable, so it is exactly what ran), else rebuilt from what the turn recorded it changed per agent, each on
// the first node that runs that agent (a deleted setting's context and node fields were not recorded per agent).

import type { AgentSpec, JsonObject } from "@omega/core";
import {
  studioPresetRunOf, type StudioCallTrySetting, type StudioPresetAgentOption, type StudioPresetAgentOverride, type StudioPresetConfig
} from "@omega/studio-protocol";

export interface StudioCallRanWith {
  /** Undefined: the turn set none (the provider's default). */
  readonly temperature: number | undefined;
  /** The tools the turn offered the agent. */
  readonly tools: readonly string[];
}

/**
 * The agent's settings in the turn: its own, with the turn's setting's changes for its agent on top. `allowed` is the
 * tools the agent may be offered (its own); a setting's tools are a subset of them (the planner checks that).
 */
export function studioCallRanWith(agent: AgentSpec, allowed: readonly string[], metadata: JsonObject | undefined): StudioCallRanWith {
  const changed: StudioPresetAgentOverride = studioPresetRunOf(metadata)?.agents[agent.id] ?? {};
  const temperature = typeof changed.temperature === "number" ? changed.temperature : agent.temperature;
  return { temperature, tools: Array.isArray(changed.tools) ? changed.tools.filter((name) => allowed.includes(name)) : [...allowed] };
}

/**
 * The setting the turn ran with, as a setting made from a try keeps it. `kept` is that version's configuration, when
 * the setting still has it; `agents` the entry's agent nodes (to place a rebuilt agent's settings on its node).
 */
export function studioTurnSetting(
  metadata: JsonObject | undefined, kept: StudioPresetConfig | undefined, agents: readonly StudioPresetAgentOption[]
): StudioCallTrySetting {
  const ran = studioPresetRunOf(metadata);
  if (ran === undefined) return { preset: null, config: {}, rebuilt: false };
  const preset = { id: ran.id, name: ran.name, version: ran.version };
  if (kept !== undefined) return { preset, config: kept, rebuilt: false };
  const nodes: Record<string, JsonObject> = {};
  for (const [agentId, settings] of Object.entries(ran.agents)) {
    const node = agents.find((item) => item.agentId === agentId && !item.inline);
    const fields = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
    if (node !== undefined && Object.keys(fields).length > 0) nodes[node.nodeId] = fields as JsonObject;
  }
  return { preset, config: Object.keys(nodes).length === 0 ? {} : { nodes }, rebuilt: true };
}
