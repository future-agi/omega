/**
 * A chat takes the best of its notes by rank and never asks a model which of them to use.
 *
 * The runtime lets an agent's own model choose among the ranked notes when the store offers it (`perSearchSelector`). In a
 * chat with a history that is one to four more requests before an answer. A chat's store does not offer it. Nothing else
 * changes: the ranking, the limit and the rule for questions about the person stay the runtime's defaults. They are not
 * written into the chat's memory policy: a written `answerFromRecalledEvidence: true` also holds for ordinary questions, and
 * "why is the sky blue?" would then have to be answered from the notes only.
 *
 * `OMEGA_CHAT_MEMORY_PROFILE=conversational-model100` lets the model choose.
 *
 * A question about the person ("what do you know about me?") gets every saved fact (about-the-person.ts).
 */
import type { MemoryQuery, MemorySearchResult, MemoryStore } from "@omega/core";
import { withFactsAboutThePerson } from "./about-the-person.js";
import { CHAT_AGENT_ID, resolveChatMemoryProfile } from "./agent-runtime.js";
import { isFixedMember } from "./fixed-member.js";

/** `isOwn`: who writes is the person whose facts these are. In a bot that is not known, and the question is a search as any other. */
export function withRankedRecall<S extends MemoryStore>(store: S, isOwn = true): S {
  if (
    resolveChatMemoryProfile(process.env["OMEGA_CHAT_MEMORY_PROFILE"]) === "conversational-model100"
  )
    return store;
  return new Proxy(store, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (
        typeof value !== "function" ||
        property === "constructor" ||
        isFixedMember(target, property)
      )
        return value;
      if (property === "search" && isOwn) {
        return async (query: MemoryQuery, ...rest: unknown[]): Promise<MemorySearchResult[]> =>
          withFactsAboutThePerson(
            target,
            query,
            (await value.call(target, query, ...rest)) as MemorySearchResult[],
            CHAT_AGENT_ID,
          );
      }
      return value.bind(target);
    },
    getOwnPropertyDescriptor(target, property) {
      return property === "perSearchSelector"
        ? undefined
        : Reflect.getOwnPropertyDescriptor(target, property);
    },
  });
}
