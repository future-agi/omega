// An entry's model need: one concern, pure over the entry and the credentials. The models an entry calls are read from
// what it declares (its agent, the agents it carries, and the agents inline in its graph and in workflows nested in
// it), in that order; each one whose prefix reaches a provider Studio knows (`providerOf`: by default the vendors of
// providers.ts; routes.ts adds the one key's for a futureagi:<catalogue-id> model while Core's route is there) is
// ready when `ready` says so for that provider and model (a session key, a usable environment variable, or a catalogue
// id the gateway listed for the one key). The need names the first model that is not ready (else the first known one),
// its provider and its setup line (for the variable core would read: providers.ts setupCommandFor). A model the
// project's own code provides (no known prefix) is never asked about. `ownAddress` names where runs send the provider's key
// when that is not the provider, so a person knows it before pasting one.

import type { AgentSpec, AgentWorkflow } from "@omega/core";
import type { StudioModelLeg, StudioModelNeed } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { publicProvider, studioProviderOfModel, type StudioProviderDefinition } from "./providers.js";

/** The model ids an entry's agents name, first seen first. */
export function entryModels(entry: StudioProjectEntry): string[] {
  const models: string[] = [];
  const add = (agent: unknown) => {
    const model = (agent as Partial<AgentSpec> | undefined)?.model;
    if (typeof model === "string" && model !== "" && !models.includes(model)) models.push(model);
  };
  const body = entry.body;
  if (body === undefined) return models;
  add(body.agent);
  for (const agent of body.agents) add(agent);
  walkWorkflow(body.workflow, add, 0);
  return models;
}

function walkWorkflow(workflow: AgentWorkflow | undefined, add: (agent: unknown) => void, depth: number): void {
  if (workflow === undefined || depth > 8 || !Array.isArray(workflow.nodes)) return;
  for (const node of workflow.nodes) {
    const config = (node.config ?? {}) as Record<string, unknown>;
    if (node.kind === "agent") add(config.agent);
    const nested = config.workflow;
    if (typeof nested === "object" && nested !== null && Array.isArray((nested as AgentWorkflow).nodes)) walkWorkflow(nested as AgentWorkflow, add, depth + 1);
  }
}

export function modelNeedOf(
  entry: StudioProjectEntry, ready: (provider: StudioProviderDefinition, model: string) => boolean,
  setup: (provider: StudioProviderDefinition) => string = (provider) => provider.setupCommand,
  providerOf: (model: string) => StudioProviderDefinition | undefined = studioProviderOfModel,
  why?: (provider: StudioProviderDefinition, model: string) => string | undefined,
  legOf?: (model: string) => StudioModelLeg | undefined,
  ownAddress?: (provider: StudioProviderDefinition) => string | undefined
): StudioModelNeed {
  const known = entryModels(entry).flatMap((model) => {
    const provider = providerOf(model);
    return provider === undefined ? [] : [{ model, provider, ready: ready(provider, model) }];
  });
  const asked = known.find((item) => !item.ready) ?? known[0];
  // With a one key already set, this is a diagnostic, not a shell command. Keep the existing protocol shape:
  // futureagi + not ready + setupNeedsRestart false carries display-only text (the add-model sheet never copies it).
  const problem = asked === undefined || asked.ready ? undefined : why?.(asked.provider, asked.model);
  return {
    entryId: entry.id,
    model: asked?.model ?? null,
    ready: known.every((item) => item.ready),
    provider: asked === undefined ? null : publicProvider(asked.provider, ownAddress?.(asked.provider)),
    alternatives: [],
    setupCommand: asked === undefined || asked.ready ? null : problem ?? setup(asked.provider),
    setupNeedsRestart: asked !== undefined && !asked.ready && problem === undefined,
    models: known.map((item) => {
      const leg = legOf?.(item.model);
      return { model: item.model, provider: item.provider.id, ready: item.ready, ...(leg === undefined ? {} : { leg }) };
    })
  };
}
