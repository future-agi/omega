import type { ChatRuntimeCapabilityManifest } from "./omega-runtime.js";

/**
 * Operating-environment fields derived from the frozen runtime capability manifest, so the system
 * prompt tells the model which cognitive organs are actually live and which coordination surfaces
 * it can dispatch work through. Everything here is DERIVED from the manifest — an organ the
 * manifest reports off is never named, and a fail-closed (all-false) manifest yields no fields at
 * all: absence, not a lie.
 */
export interface ChatOrganAwareness {
  readonly organs?: readonly string[];
  readonly coordination?: readonly string[];
}

/** Manifest boolean → plain mechanism name. Order fixed so the prompt line is stable across runs. */
const ORGAN_MECHANISM_NAMES: readonly (readonly [
  keyof ChatRuntimeCapabilityManifest["organs"],
  string
])[] = [
  ["contextManager", "context manager"],
  ["curiosity", "curiosity"],
  ["foraging", "foraging"],
  ["pressure", "pressure regime"],
  ["embodiment", "embodiment + stall detection"],
  ["embodiedCuriosity", "embodied curiosity"],
  ["toolSkill", "tool-skill"],
  ["embodiedToolLoop", "forge hints"],
  ["contextRot", "context-rot detection"],
  ["toolForgeEngine", "tool forge"]
];

/** Coordination tools worth announcing, in dispatch order. Only names present in the manifest render. */
const COORDINATION_TOOL_NAMES: readonly string[] = [
  "plan_task_tree",
  "dispatch_task_tree",
  "run_task_tree",
  "delegate_to_society",
  "wide_research"
];

export function chatOrganAwarenessFromManifest(
  manifest: ChatRuntimeCapabilityManifest | undefined
): ChatOrganAwareness {
  if (manifest === undefined) return {};
  const organs: string[] = [];
  for (const [key, name] of ORGAN_MECHANISM_NAMES) {
    if (!manifest.organs[key]) continue;
    // Metacognition is not a standalone entry: it qualifies the context manager it gates.
    organs.push(key === "contextManager" && manifest.organs.metacognition ? `${name} (metacognition-gated)` : name);
  }
  const toolNames = new Set(manifest.tools);
  const coordination = COORDINATION_TOOL_NAMES.filter((name) => toolNames.has(name));
  return {
    ...(organs.length > 0 ? { organs } : {}),
    ...(coordination.length > 0 ? { coordination } : {})
  };
}
