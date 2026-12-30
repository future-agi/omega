/**
 * Where `omega society run` stops at the latest. No run starts without a limit, unless its model costs nothing. A module of
 * its own, loaded when a run starts: the help of every command reads society-run-command.ts and needs none of this.
 */
import type { ModelProvider } from "@omega/core";
import { type SwarmSpendCap, spendCapWords, swarmSpendCap } from "../chat/hard-budget.js";
import { FEW_AGENTS } from "../chat/swarm-question.js";
import { DEFAULT_MAX_MEMBERS } from "./elastic-turn.js";
import type { SocietyRunBudgetLimits } from "./run-budget.js";
import { DEFAULT_MAX_AGENTS } from "./run-society.js";

export interface CapOfSocietyRun {
  /** For the report; null when the model costs nothing and no budget was given. */
  readonly spendCap: SwarmSpendCap | null;
  readonly budgetLimits: SocietyRunBudgetLimits | undefined;
  /** The line on stderr before a large run starts. */
  readonly said: string | undefined;
}

export function capOfSocietyRun(run: {
  readonly provider: ModelProvider;
  /** `--token-budget` and `--cost-budget-usd`. */
  readonly fromFlags: SocietyRunBudgetLimits | undefined;
  readonly route: "fixed" | "elastic" | "tree";
  readonly maxAgents: number | undefined;
}): CapOfSocietyRun {
  const { provider, fromFlags, route, maxAgents } = run;
  if (fromFlags === undefined && provider.billing === "free")
    return { spendCap: null, budgetLimits: undefined, said: undefined };
  const fewest = route === "elastic" ? DEFAULT_MAX_MEMBERS : DEFAULT_MAX_AGENTS;
  const spendCap = swarmSpendCap({ agents: maxAgents ?? fewest, run: fromFlags });
  const { from, ...budgetLimits } = spendCap;
  return { spendCap, budgetLimits, said: largeSwarm(spendCap, maxAgents) };
}

/**
 * More agents than a chat starts without a question run here only when their number was typed (`--max-agents`), so that is
 * the yes to them, and nobody is asked again. One line says what was agreed to: how many, and where they stop.
 */
function largeSwarm(cap: SwarmSpendCap, maxAgents: number | undefined): string | undefined {
  if (maxAgents === undefined || maxAgents <= FEW_AGENTS) return undefined;
  const many = Number.isFinite(maxAgents)
    ? `up to ${maxAgents.toLocaleString("en-US")} agents`
    : "any number of agents";
  const other =
    cap.from === "default" ? " (--token-budget or --cost-budget-usd sets another limit)" : "";
  return `society run: starts ${many}. All stop at ${spendCapWords(cap)}${other}.\n`;
}
