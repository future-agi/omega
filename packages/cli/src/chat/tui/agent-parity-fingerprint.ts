import { createAlphaParityRuntimeComposition } from "@omega/agent-harness/agent";

/**
 * Static composition metadata for comparisons only. It deliberately is not a receipt and cannot
 * be used as a substitute for an `AgentTaskResult.alphaParityReceipt` at the release boundary.
 */
export const TUI_ALPHA_PARITY_COMPOSITION_REFERENCE = createAlphaParityRuntimeComposition().reference;
