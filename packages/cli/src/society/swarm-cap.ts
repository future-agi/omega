/**
 * The limit of a large team in the chat: more agents than start without a question never work without one. A chat with a
 * limit of its own keeps that one; else the team stops at the default for its size (hard-budget.ts), and what its agents
 * finished is kept.
 */
import { swarmSpendCap } from "../chat/hard-budget.js";
import { FEW_AGENTS } from "../chat/swarm-question.js";
import { plainNumber } from "../chat/tui/team-words.js";
import type { SocietySpendSession } from "./society-usage-ledger.js";

export function cappedSwarm(
  session: SocietySpendSession | undefined,
  agents: number,
): { readonly session?: SocietySpendSession } {
  if (agents <= FEW_AGENTS || session?.isCapped?.() === true)
    return session === undefined ? {} : { session };
  const { tokens = Number.POSITIVE_INFINITY } = swarmSpendCap({ agents });
  return {
    session: {
      ...session,
      blockReason: (own) =>
        session?.blockReason(own) ??
        (own.inputTokens + own.outputTokens < tokens
          ? undefined
          : `limit of ${plainNumber(tokens)} tokens for ${plainNumber(agents)} agents, /budget sets one in dollars`),
    },
  };
}
