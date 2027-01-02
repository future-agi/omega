import type { ModelProvider } from "@omega/core";
import {
  CHANGED_LINES_HEADING as CORE_CHANGED_LINES_HEADING,
  ChatTurnPrompts as CoreChatTurnPrompts,
  DETAILED_SECTION_HEADING as CORE_DETAILED_SECTION_HEADING,
  keepsOneSystemPrompt as coreKeepsOneSystemPrompt,
  type ChatTurnPrompt,
  type ChatTurnPromptInput,
  type ChatTurnPromptsOptions,
  type KeepsOneSystemPromptOptions,
} from "@omega/core/prompt-discipline";
import { LIVING_BRIEF_MARKER } from "../living-memory-hook.js";
import { routeBilling } from "../providers/resolve-selection.js";
import { omegaWrote, stillOmegas } from "./request-lines.js";

export type {
  ChatTurnPrompt,
  ChatTurnPromptInput,
  ChatTurnPromptsOptions,
  KeepsOneSystemPromptOptions,
};

export const CHANGED_LINES_HEADING = omegaWrote(CORE_CHANGED_LINES_HEADING);
export const DETAILED_SECTION_HEADING = omegaWrote(CORE_DETAILED_SECTION_HEADING);

/**
 * Whether the chat keeps one system prompt on `provider`'s route: Anthropic and OpenAI with an API key, at the vendor's
 * own address, and the ChatGPT sign-in. Any other subscription sign-in, a gateway, a user's own address and every other
 * vendor keep the prompt composed for each turn.
 */
export function keepsOneSystemPrompt(
  provider: ModelProvider | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  return coreKeepsOneSystemPrompt(provider, env, { routeBilling });
}

/** The system prompt a chat sends, turn by turn. One instance for each chat session. */
export class ChatTurnPrompts extends CoreChatTurnPrompts {
  constructor(options?: ChatTurnPromptsOptions) {
    super({
      livingBriefMarker: LIVING_BRIEF_MARKER,
      changedLinesHeading: CHANGED_LINES_HEADING,
      detailedSectionHeading: DETAILED_SECTION_HEADING,
      preserveLineProvenance: stillOmegas,
      ...options,
    });
  }
}
