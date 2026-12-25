/**
 * The notes under a team's answer for a person at a terminal: `/society` and a chat's team there. What a script reads
 * (`omega society run`, `omega chat -p`, `--json`, a pipe) keeps the words of `SOCIETY_PLAN_SUBSTITUTED_NOTE`,
 * `SOCIETY_CHAIN_WITHOUT_REASON_NOTE` and `SOCIETY_ELASTIC_WHOLE_TASK_NOTE`.
 */

/** Stands for `SOCIETY_PLAN_SUBSTITUTED_NOTE`. */
export const PLAIN_PLAN_SUBSTITUTED_NOTE =
  "_Note: no usable plan came back for part of this work, so the team split your request in a standard way. " +
  "Check that the answer covers all you asked for._";

/** Stands for `SOCIETY_CHAIN_WITHOUT_REASON_NOTE`. */
export const PLAIN_CHAIN_WITHOUT_REASON_NOTE =
  "_Note: the plan that came back had each step wait for the one before it and gave no reason, " +
  "so it was not used._";

/** Stands for `SOCIETY_ELASTIC_WHOLE_TASK_NOTE`. */
export const PLAIN_WHOLE_TASK_NOTE =
  "_Note: no usable split came back for this work, so one member worked on your whole request at least once " +
  "instead of a team._";
