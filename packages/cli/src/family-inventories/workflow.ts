import type { FamilyCommandInventory } from "../family-command-lines.js";
import { workflowRunStoreUsageFragment } from "../workflow-run-store-path.js";

/**
 * The `workflow` family's command inventory — the ONE list `omega workflow --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const WORKFLOW_COMMANDS: FamilyCommandInventory = {
  family: "workflow",
  lines: [
  { usage: `omega workflow validate omega.workflow.json [--json]` },
  { usage: `omega workflow run omega.workflow.json [--input "do the thing"] [--input-json '{"route":"fast"}'] [--spec omega.agent.json] [--provider <provider>] [--backend <vendor>] [--model <id>] [--base-url <url>] [--max-turns <n>] [--max-supersteps <n>] [--stream] [--server http://127.0.0.1:8787] ${workflowRunStoreUsageFragment()} [--json]` },
  { usage: `omega workflow eval omega.workflow.json --suite omega.workflow.eval.json [--spec omega.agent.json] [--provider <provider>] [--backend <vendor>] [--model <id>] [--max-turns <n>] [--max-supersteps <n>] [--record-run --save-suite --eval-store .omega/evals.json|.omega/evals.sqlite] [--tag <tag>] [--author <id>] [--label <label>] [--force-new-version] [--trace-out .omega/traces/workflow-eval.json] [--repeats N] [--json]` },
  { usage: `omega workflow eval-compare <baselineWorkflowEvalRunId> <candidateWorkflowEvalRunId> [--eval-store .omega/evals.json|.omega/evals.sqlite] [--out workflow.eval-compare.json] [--fail-on-regression|--fail-on-critical] [--json]` },
  { usage: `omega workflow optimize --plan omega.workflow.optimize.json [--communication-profile communication.profile.json|--communication-policy latest] [--ship-cockpit-route-dispatch-plan release.scorecard.json] [--selected-workflow-out .omega/selected.workflow.json] [--trace-out .omega/traces/workflow-optimization.json] [--repeats N] [--json]` },
  { usage: `omega workflow adapt-communication --workflow-eval-result workflow.eval.json [--base-profile communication.profile.json] [--profile-out communication.profile.json] [--json]` },
  { usage: `omega workflow communication-policy save [--profile communication.profile.json|--adaptation communication.adapt.json|--workflow-optimization-result workflow.opt.json] [--policy-id team-coordination] [--status accepted] [--store .omega/workflow-communication-policies.json] [--json]` },
  { usage: `omega workflow communication-policy promote-from-optimization --workflow-optimization-result workflow.opt.json [--policy-id team-coordination] [--release-id release] [--json]` },
  { usage: `omega workflow communication-policy list [--store .omega/workflow-communication-policies.json] [--status accepted|promoted] [--json]` },
  { usage: `omega workflow communication-policy promote <policyRecordId> [--reviewer id] [--json]` },
  { usage: `omega workflow dispatch-policy-receipt save [receipt.json|--receipt receipt.json] [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--json]` },
  { usage: `omega workflow dispatch-policy-receipt list [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--candidate-id id] [--route validation] [--json]` },
  { usage: `omega workflow dispatch-policy-receipt get <receiptId> [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--json]` },
  { usage: `omega workflow dispatch-policy-receipt materialize-memory <receiptId> [--store .omega/workflow-dispatch-policy-promotion-receipts.json] [--memory-store .omega/memory.json] [--scope agent] [--agent-id id] [--json]` },
  { usage: `omega workflow list [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--status succeeded|failed|waiting] [--json]` },
  { usage: `omega workflow approvals [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--json]` },
  { usage: `omega workflow approve <runId> [--approval <approvalId>] [--reject] [--reason "why"] [--approver id] [--release-claim] [--allow-unfingerprinted-checkpoint] [--allow-graph-change] [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--json]` },
  { usage: `omega workflow get <runId> [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--json]` },
  { usage: `omega workflow evidence <runId> [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--json]` },
  { usage: `omega workflow resume <runId> [--checkpoint latest|checkpointId] [--value text|--value-json json] [--resume-key key] [--release-claim] [--allow-unfingerprinted-checkpoint] [--allow-graph-change] [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--json]` },
  { usage: `omega workflow expire [--dry-run] [--run-store .omega/workflow-runs.json|.omega/workflow-runs.sqlite] [--json]` },
  ]
};
