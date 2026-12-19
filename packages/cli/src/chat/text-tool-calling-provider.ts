import { withTextToolCalling, type ModelProvider } from "@omega/core";

/** Explicit opt-in for ReAct text tool-calling on a custom or local route whose capability is unknown. */
export const CHAT_TEXT_TOOL_CALLING_FLAG = "--text-tool-calling";

export interface ChatTextToolCallingPreparationOptions {
  /** Unknown capability routes are wrapped only when the caller has identified the route as custom/local. */
  readonly allowUnknown?: boolean;
}

export interface ChatTextToolCallingPreparation {
  readonly provider: ModelProvider;
  readonly active: boolean;
  readonly capability: "yes" | "no" | "unknown";
}

/**
 * Install the non-streaming ReAct adapter at the chat provider boundary.
 *
 * A resolved `no` is authoritative and needs no operator flag. An unknown route stays untouched by
 * default; callers may opt in for a known custom/local route with `--text-tool-calling`.
 */
export function prepareChatTextToolCallingProvider(
  provider: ModelProvider,
  options: ChatTextToolCallingPreparationOptions = {},
): ChatTextToolCallingPreparation {
  const capability = provider.capabilities?.toolCalling?.value ?? "unknown";
  const active = capability === "no" || (capability === "unknown" && options.allowUnknown === true);
  return active
    ? { provider: withTextToolCalling(provider), active: true, capability }
    : { provider, active: false, capability };
}

export function textToolCallingNotice(provider: ModelProvider): string {
  return `Text tool-calling active for ${provider.id}; responses will not stream.`;
}
