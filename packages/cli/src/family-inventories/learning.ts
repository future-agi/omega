import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `learning` family's command inventory — the ONE list `omega learning --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const LEARNING_COMMANDS: FamilyCommandInventory = {
  family: "learning",
  lines: [
  { usage: `omega learning feedback-from-eval <evalRunId> --spec omega.agent.json [--eval-store .omega/evals.json|.omega/evals.sqlite] [--store .omega/learning.json] [--include-passed-cases] [--limit 5] [--owner-id user] [--release-id release] [--tag tag] [--out .omega/learning/feedback.json] [--json]` },
  { usage: `omega learning feedback-from-trace <traceId> --spec omega.agent.json --trace-file .omega/traces/run.json [--related-trace-id trace] [--store .omega/learning.json] [--plan-artifacts] [--materialize] [--queue-reviews] [--json]` },
  { usage: `omega learning feedback-from-trace-trend --spec omega.agent.json --trace-file .omega/traces/run.json [--trace-id trace] [--min-occurrences 2] [--max-groups 12] [--plan-artifacts] [--materialize] [--queue-reviews] [--json]` },
  { usage: `omega learning artifact-plan <learningItemId> --spec omega.agent.json [--store .omega/learning.json] [--workflow-id workflow] [--release-id release] [--owner-id user] [--input "..."] [--include-optional-artifacts] [--out .omega/learning/artifact-plan.json] [--json]` },
  { usage: `omega learning materialize-plan <artifact-plan.json> [--eval-store .omega/evals.json|.omega/evals.sqlite] [--regression-store .omega/regression-packs.json] [--kind agent_eval_case] [--item-id item] [--owner-id user] [--release-id release] [--save-without-review] [--out .omega/learning/materialization.json] [--json]` },
  { usage: `omega learning queue-reviews <materialization.json> [--review-store .omega/learning-reviews.json] [--owner-id user] [--json]` },
  { usage: `omega learning review-list [--review-store .omega/learning-reviews.json] [--status pending] [--json]` },
  { usage: `omega learning review-approve <reviewId> [--review-store .omega/learning-reviews.json] [--reviewer-id user] [--notes "..."] [--json]` },
  { usage: `omega learning review-reject <reviewId> [--review-store .omega/learning-reviews.json] [--reviewer-id user] [--notes "..."] [--json]` },
  { usage: `omega learning review-apply <reviewId> [--review-store .omega/learning-reviews.json] [--runbook-store .omega/learning-runbooks.json] [--release-checklist-store .omega/learning-release-checklist.json] [--skill-store .omega/learning-skills.json] [--workflow-communication-policy-store .omega/workflow-communication-policies.json] [--memory-store .omega/memory.json] [--eval-store .omega/evals.json] [--regression-store .omega/regression-packs.json] [--require-skill-gates] [--applied-by user] [--json]` },
  { usage: `omega learning runbook-list [--runbook-store .omega/learning-runbooks.json] [--agent-id agent] [--json]` },
  { usage: `omega learning release-checklist-list [--release-checklist-store .omega/learning-release-checklist.json] [--release-id release] [--json]` },
  { usage: `omega learning skill-list [--skill-store .omega/learning-skills.json] [--agent-id agent] [--json]` },
  ]
};
