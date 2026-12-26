/**
 * What stands at the end of the instructions of every request of a chat: the project's memory blocks, the saved facts while they are few
 * (few-facts.ts), and behind them the person's rules. Read when a turn begins, so a rule holds from the next message on. The text changes only when
 * one of them changes.
 */
import type { MemoryStore } from "@omega/core";
import type { FewFacts } from "./few-facts.js";
import {
  type ChatMemoryBlockSendSetting,
  planChatMemoryBlockSend,
  renderChatMemoryBlockSection,
} from "./memory-block-send.js";
import { chatScopeMemoryBlockReader } from "./memory-transparency-surface.js";
import { holdPlacesOnly, type RulePlace, rulesHere, rulesSection } from "./rules.js";

/** In the place of rules that are there and cannot be read: nobody else would notice that they do not hold. */
export const RULES_UNREADABLE =
  "The person you work for has saved rules for you, and Omega cannot read their file now (rules/rules.json in the Omega home). Say so once, at the start of your next answer.";

export interface StandingSectionInput {
  readonly memory: MemoryStore;
  readonly scope: Parameters<typeof chatScopeMemoryBlockReader>[1];
  readonly send: ChatMemoryBlockSendSetting;
  readonly rules: RulePlace;
  /** For a chat that answers other people (`omega gateway`): no word of the owner's rules goes along, and their places are asked about all the same. */
  readonly onlyPlaces?: boolean;
  /** Absent where facts come only with the messages that they resemble, as in a script. */
  readonly facts?: FewFacts | undefined;
}

/** A reader of that text. When the rules cannot be read, the ones that were read last stay in force; a chat that has read none tells the person. */
export function standingSectionReader({
  memory,
  scope,
  send,
  rules,
  onlyPlaces,
  facts,
}: StandingSectionInput): (opening?: string) => Promise<string> {
  const readBlocks = chatScopeMemoryBlockReader(memory, scope);
  let lastRules: string | undefined;
  return async (opening) => {
    const blocks = send.enabled ? ((await readBlocks().catch(() => undefined)) ?? []) : [];
    lastRules =
      onlyPlaces === true
        ? await holdPlacesOnly(rules).then(
            () => "",
            () => "",
          )
        : await rulesHere(rules).then(rulesSection, () => lastRules ?? RULES_UNREADABLE);
    return [
      renderChatMemoryBlockSection(planChatMemoryBlockSend(blocks, send.capTokens)),
      (await facts?.section(opening)) ?? "",
      lastRules,
    ]
      .filter((part) => part !== "")
      .join("\n\n");
  };
}
