import type { OmegaAgentHandle } from "@omega/agent-harness/agents";
import type { AgentWorkflow } from "@omega/core";
import { omegaAgentApp } from "./execution.js";

/** Explicit project entry. The factory is called per invocation, in Studio's worker, never in the browser. */
export interface OmegaAgentStudioEntry {
  readonly kind: "omega-agent";
  readonly id: string;
  readonly name: string;
  /** Recreate the same workspace/provider/policies after a restart. Own and close each returned handle. */
  readonly create: () => Promise<OmegaAgentHandle>;
}

export function omegaAgentEntry(options: Omit<OmegaAgentStudioEntry, "kind">): OmegaAgentStudioEntry {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(options.id) || !options.name.trim() || typeof options.create !== "function") {
    throw new TypeError("An Omega Agents entry needs an id, name and handle factory");
  }
  return Object.freeze({ ...options, kind: "omega-agent" });
}

export function isOmegaAgentEntry(value: unknown): value is OmegaAgentStudioEntry {
  if (value === null || typeof value !== "object") return false;
  const own = Object.getOwnPropertyDescriptors(value);
  return own.kind?.value === "omega-agent" && typeof own.id?.value === "string" &&
    typeof own.name?.value === "string" && typeof own.create?.value === "function";
}

/** Studio registration, structurally typed so the adapter never imports Studio internals. */
export const omegaAgentEntryKind = {
  kind: "omega-agent",
  matches: isOmegaAgentEntry,
  load(value: unknown) {
    if (!isOmegaAgentEntry(value)) throw new TypeError("Expected an omegaAgentEntry descriptor");
    const entry = omegaAgentEntry(value);
    // This is an execution envelope, NOT a prediction of the agent's decisions. The graph API hides it.
    const workflow: AgentWorkflow = {
      id: entry.id, name: entry.name, version: "1", nodes: [{ id: "agent", kind: "agent", label: entry.name }],
      edges: [], entryNodeIds: ["agent"], outputNodeId: "agent", metadata: { studioAdapter: "omega-agent" }
    };
    return { workflow, agents: [], tools: [], fixture: { workflow, app: omegaAgentApp(entry, workflow) } };
  }
};
