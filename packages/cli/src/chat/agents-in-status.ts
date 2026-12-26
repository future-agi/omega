import type { JsonObject } from "@omega/core";
import { modelElasticConcurrency } from "./task-tree-elastic/input.js";

/** The routes that somebody chose with `/society` or `/workflow`. */
interface ChosenRoutes {
  readonly societyModeOn?: boolean;
  readonly societyAutoMode?: boolean;
  readonly societyElasticMode?: boolean;
  /** The most agents of a team for one message, set with `/society-config agents`. */
  readonly maxAgents?: number;
  /** Agents may change files, each in a copy of its own (`/society-config member-copies on`). */
  readonly memberCopies?: boolean;
}
type Env = Readonly<Record<string, string | undefined>>;

/**
 * What is true about agents in this chat, first in the status a model reads. Without it the model read
 * `societyModeOn: false` and `subagents.total: 2`, and told a person who had asked for many agents that "society mode is
 * off" and that two or six agents are the most.
 */
export function agentsInStatus(
  names: ReadonlySet<string>,
  { maxAgents }: ChosenRoutes = {},
  env: Env = process.env,
): JsonObject | undefined {
  // `delegate_to_society` takes 12 agents at most, so a chat that has only that says nothing about any number.
  if (!names.has("run_task_tree")) return undefined;
  const usual = modelElasticConcurrency(undefined, env);
  const most = modelElasticConcurrency(Number.MAX_SAFE_INTEGER, env);
  return {
    howMany: "no fixed limit: as many as the work has parts",
    atTheSameTime: usual === most ? most : `${usual}, up to ${most} with maxConcurrent`,
    startWith: "run_task_tree with route elastic and maxMembers",
    // Who has set a number for the team of a message knows that a few can be the most.
    tellThePerson: `how many work at the same time, and that the next ones start as places get free${maxAgents === undefined ? "; never that agents are off or that a few are the most" : ""}`,
  };
}

/**
 * Only what was chosen, in words that a person may read: what nobody turned on says nothing about starting agents. The
 * words are what `societyFanOutPlan` then does with a message, as in the receipt of `/society-mode`.
 */
export function chosenRoutes(routing: ChosenRoutes): JsonObject {
  const { societyModeOn, societyAutoMode, societyElasticMode, maxAgents, memberCopies } = routing;
  const most =
    maxAgents === undefined ? "" : `; at most ${maxAgents} agents, set with /society-config agents`;
  if (societyElasticMode === true) return { teams: `${TEAM}, more agents for more parts${most}` };
  if (societyModeOn === true)
    return { teams: `${memberCopies === true ? TEAM_WITH_COPIES : TEAM}${most}` };
  if (societyAutoMode === true)
    return { teams: `Omega decides for each message whether a team works on it${most}` };
  return {};
}

const TEAM_WITH_COPIES =
  "one agent for small talk; a team for questions and research that can be split, and for changes to files and commands, each agent in a copy of its own";
const TEAM =
  "one agent for small talk, changes to files and commands; a team for questions and research that can be split";
