import {
  chatPromptCacheOptions as coreChatPromptCacheOptions,
  type PromptCachePolicyOptions,
  type StickyPromptCacheOptions,
} from "@omega/core/prompt-discipline";
import { CHAT_ALPHA_PARITY_COST_OPTIONS } from "./omega-runtime.js";

export {
  FOLDED_CHAT_NOTICE,
  foldedHistory,
  mayFoldAndAskAgain,
  type FoldedRetryTurnState,
  type PromptCachePolicyOptions,
  type StickyPromptCacheOptions,
} from "@omega/core/prompt-discipline";

/** Keep interactive chat surfaces on the same sticky prompt-cache and overflow policy. */
export function chatPromptCacheOptions(
  sessionId: string,
  policy?: PromptCachePolicyOptions,
): StickyPromptCacheOptions {
  return coreChatPromptCacheOptions(sessionId, {
    contextOverflowRefillFraction: CHAT_ALPHA_PARITY_COST_OPTIONS.contextOverflowRefillFraction,
    cacheSafeOverflowTrim: CHAT_ALPHA_PARITY_COST_OPTIONS.cacheSafeOverflowTrim,
    ...policy,
  });
}
