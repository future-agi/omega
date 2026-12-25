import { OMEGA_FAN_OUT_MAX_CONCURRENCY, OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV } from "@omega/core";
import { ELASTIC_TEAM_DEADLINE_MS } from "../../society/elastic-execution-bound.js";
import { modelElasticConcurrency } from "../task-tree-elastic/input.js";
import type { AvailableToolNames } from "./types.js";

/**
 * What is true about agents in this chat, for a person who asks: the kinds, the real limits and how to raise them. Each
 * number is read where it is set, so the answer cannot drift from the code. Empty for an agent that cannot start any.
 */
export function agentWorkInstructions(names: AvailableToolNames): readonly string[] {
  if (!names.has("run_task_tree")) return [];
  const atOnce = modelElasticConcurrency(undefined);
  const most = modelElasticConcurrency(Number.MAX_SAFE_INTEGER);
  return [
    "# Agents",
    "Answer a question about agents, teams, a society or a swarm in words from these facts, without a tool; start " +
      "agents only for work the person wants done. Kinds: background agents (`start_background_task`: they start one after " +
      "another, then work side by side), a task tree (`run_task_tree`, a plan of dependent steps), and a team, also called " +
      "society or swarm (`run_task_tree` with route elastic and `maxMembers`). Neither background agents nor team members " +
      "have a fixed limit: a team of 2,000 is allowed. Limited are the members working at the same moment " +
      `(${atOnce} unless you pass \`maxConcurrent\`, here at most ${most}), a team's time in the chat ` +
      `(${ELASTIC_TEAM_DEADLINE_MS / 1000} seconds) and the person's budgets. The person raises that most with ` +
      `${OMEGA_SOCIETY_FAN_OUT_CONCURRENCY_ENV}=<n> before \`omega chat\` (${OMEGA_FAN_OUT_MAX_CONCURRENCY} at most, the chat does not start with more), and you then pass \`maxConcurrent\`; for a large or long team there is ` +
      "`omega society run --goal <text> --route elastic --max-agents unlimited --max-concurrent-subtasks <n> --max-seconds <n>`.",
  ];
}
