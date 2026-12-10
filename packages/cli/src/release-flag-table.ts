/**
 * The flags each `omega release` subcommand reads (generated; do not edit by hand).
 *
 * Generated from release-command.ts by `node packages/cli/scripts/release-flag-inventory.mjs --write`:
 * a subcommand reads a flag when its handler, or a function the handler reaches, passes the flag as a
 * literal to `valueAfter`, `valuesAfter`, `csvValuesAfter`, `optionalInt` or `optionalNumber` (it takes
 * a value) or to `hasFlag` (a switch). Each subcommand accepts only its own flags: one only a sibling
 * reads is refused like any unknown flag. `release-subcommand-flags.test.ts` derives the table again
 * and fails when the two differ.
 */

/** One subcommand: its other names and the flags it reads. */
export interface ReleaseSubcommandFlags {
  readonly aliases: readonly string[];
  readonly valueFlags: readonly string[];
  readonly booleanFlags: readonly string[];
}

export const RELEASE_SUBCOMMAND_FLAGS: Readonly<Record<string, ReleaseSubcommandFlags>> = Object.freeze({
  "create": Object.freeze({
    aliases: Object.freeze([]),
    valueFlags: Object.freeze([
      "--a2a-trust-dispatch", "--a2a-trust-recovery", "--a2a-trust-recovery-max-age-ms",
      "--a2a-trust-recovery-rehearsal", "--a2a-trust-recovery-rehearsal-max-age-ms", "--a2a-trust-repair-policy",
      "--a2a-trust-repair-policy-application", "--a2a-trust-repair-policy-rollback", "--actor",
      "--agent-orchestration-receipt", "--agent-orchestration-receipt-evidence", "--agent-trust-dispatch",
      "--agent-trust-recovery", "--agent-trust-recovery-max-age-ms", "--agent-trust-recovery-rehearsal",
      "--agent-trust-recovery-rehearsal-max-age-ms", "--app-proof-evidence", "--approval-reason", "--artifact",
      "--capabilities", "--communication-adaptation", "--communication-policy", "--communication-policy-status",
      "--communication-policy-store", "--communication-profile", "--contract-policy", "--contractPolicy",
      "--created-by", "--delegated-work-artifact", "--delegated-work-artifact-evidence",
      "--delegated-work-artifact-record", "--delegated-work-artifact-record-id", "--delegated-work-artifact-server",
      "--delegated-work-artifact-server-api-key-env", "--delegated-work-artifact-store",
      "--delegated-work-artifacts-evidence", "--delegated-work-evidence", "--delegated-work-receipt",
      "--delegated-work-record", "--delegated-work-record-id", "--delegated-work-release-evidence",
      "--delegated-work-replay-comparison", "--delegated-work-server", "--delegated-work-server-api-key-env",
      "--delegated-work-store", "--deployment-adapter", "--deployment-endpoint", "--deployment-health-url",
      "--deployment-id", "--deployment-kind", "--deployment-name", "--deployment-runtime-adapter",
      "--deployment-status", "--deployment-target", "--deployment-url", "--deployment-version", "--environment",
      "--eval-result", "--evidence-command-center-proof", "--evidence-command-center-proof-receipt",
      "--framework-check-result", "--label", "--launch-evidence-command-center",
      "--launch-evidence-command-center-evidence", "--launch-evidence-command-center-proof",
      "--launch-evidence-command-center-proof-receipt", "--live-proof-suite", "--live-proof-suite-evidence",
      "--metadata", "--model-provider-max-age-ms", "--model-provider-proof", "--model-provider-proof-receipt",
      "--model-provider-smoke", "--model-provider-smoke-evidence", "--model-provider-smoke-max-age-ms",
      "--model-provider-smoke-suite", "--model-route-policy", "--model-route-policy-file", "--model-route-policy-id",
      "--model-route-policy-record", "--model-route-policy-record-id", "--model-route-policy-store",
      "--model-route-policy-tag", "--model-route-router-id", "--model-routing-policy", "--model-routing-policy-store",
      "--no-ui-prototype-readiness", "--no-ui-readiness", "--optimization-result", "--orchestration-receipt",
      "--policy", "--prompt-id", "--prompt-store", "--prompt-version", "--prompt-version-id", "--proof-evidence",
      "--prototype-readiness", "--prototype-readiness-proof", "--provider-live-proof-suite",
      "--realtime-provider-conformance", "--realtime-provider-conformance-evidence", "--realtime-provider-evidence",
      "--reason", "--release-api-key-env", "--release-api-server", "--release-artifact", "--release-control-plane",
      "--release-server", "--release-server-api-key-env", "--release-store", "--reviewer",
      "--robot-provider-conformance", "--robotics-adapter-conformance", "--robotics-provider-conformance",
      "--robotics-provider-conformance-evidence", "--robotics-provider-evidence", "--rollback-of", "--router-id",
      "--runtime-adapter", "--runtime-adapter-store", "--runtime-adapter-target", "--runtime-adapter-target-id",
      "--runtime-session-communication-eval", "--runtime-session-communication-eval-result",
      "--runtime-session-orchestration-receipt", "--sdk-conformance", "--sdk-conformance-report",
      "--sdk-conformance-result", "--server", "--server-api-key-env", "--shared-memory-lease-learning-evidence",
      "--shared-memory-lease-learning-proof", "--shared-memory-lease-learning-proof-evidence",
      "--ship-cockpit-route-dispatch", "--ship-cockpit-route-dispatch-receipt", "--ship-route-dispatch",
      "--simulation-result", "--spec", "--store", "--subagent-replay-comparison",
      "--subagent-replay-comparison-evidence", "--trust-dispatch", "--trust-recovery", "--trust-recovery-rehearsal",
      "--trust-repair-policy", "--trust-repair-policy-application", "--trust-repair-policy-rollback",
      "--workflow-communication-adaptation", "--workflow-communication-policy", "--workflow-communication-policy-id",
      "--workflow-communication-policy-status", "--workflow-communication-policy-store",
      "--workflow-communication-profile", "--workflow-eval-result", "--workflow-id", "--workflow-optimization-result",
      "--workflow-room-proof-link", "--workflow-room-proof-repair-execution", "--workflow-room-proof-repair-receipt",
      "--workflow-runtime-provider-conformance", "--workflow-runtime-provider-conformance-evidence",
      "--workflow-runtime-provider-evidence"
    ]),
    booleanFlags: Object.freeze([
      "--allow-unverified-evidence", "--approve", "--auto-communication-policy",
      "--auto-workflow-communication-policy", "--capture-prompt", "--json", "--require-a2a-trust-evidence",
      "--require-a2a-trust-ready", "--require-a2a-trust-recovery-closure", "--require-a2a-trust-recovery-freshness",
      "--require-a2a-trust-recovery-no-drift", "--require-a2a-trust-recovery-rehearsal",
      "--require-agent-orchestration-receipt", "--require-agent-orchestration-receipt-evidence",
      "--require-agent-orchestration-receipt-ready", "--require-agent-trust-evidence", "--require-agent-trust-ready",
      "--require-agent-trust-recovery-closure", "--require-agent-trust-recovery-freshness",
      "--require-agent-trust-recovery-no-drift", "--require-agent-trust-recovery-rehearsal",
      "--require-app-proof-promotion-delta", "--require-app-proof-promotion-no-regression", "--require-benchmark",
      "--require-benchmark-evidence", "--require-benchmark-gate", "--require-benchmark-gate-pass",
      "--require-benchmark-pass", "--require-builder-evidence-command-center",
      "--require-builder-evidence-command-center-ready", "--require-delegated-work-artifact-evidence",
      "--require-delegated-work-artifacts", "--require-delegated-work-artifacts-ready",
      "--require-delegated-work-evidence", "--require-delegated-work-no-regression", "--require-delegated-work-ready",
      "--require-delegated-work-replay-comparison", "--require-evidence-command-center",
      "--require-evidence-command-center-ready", "--require-full-no-ui-prototype-ready",
      "--require-launch-evidence-command-center", "--require-launch-evidence-command-center-evidence",
      "--require-launch-evidence-command-center-ready", "--require-model-provider-challenge",
      "--require-model-provider-ready", "--require-model-provider-smoke", "--require-model-provider-smoke-challenge",
      "--require-model-provider-smoke-evidence", "--require-model-provider-smoke-ready",
      "--require-model-route-policy", "--require-model-route-policy-evidence", "--require-model-routing-policy",
      "--require-no-ui-prototype-ready", "--require-orchestration-receipt", "--require-orchestration-receipt-ready",
      "--require-proof-promotion-delta", "--require-proof-promotion-no-regression", "--require-prototype-readiness",
      "--require-prototype-ready", "--require-realtime-provider-conformance",
      "--require-realtime-provider-conformance-ready", "--require-realtime-provider-evidence",
      "--require-realtime-provider-ready", "--require-robot-provider-evidence", "--require-robot-provider-ready",
      "--require-robotics-adapter-conformance", "--require-robotics-provider-conformance",
      "--require-robotics-provider-conformance-ready", "--require-robotics-provider-evidence",
      "--require-robotics-provider-ready", "--require-runtime-session-orchestration-receipt",
      "--require-runtime-session-orchestration-receipt-ready", "--require-sdk-conformance",
      "--require-sdk-conformance-report", "--require-self-improvement-benchmark",
      "--require-self-improvement-benchmark-pass", "--require-shared-memory-lease-learning",
      "--require-shared-memory-lease-learning-applied", "--require-shared-memory-lease-learning-evidence",
      "--require-shared-memory-lease-learning-ready", "--require-ship-cockpit-route-dispatch",
      "--require-ship-cockpit-route-dispatch-evidence", "--require-ship-route-dispatch",
      "--require-subagent-replay-comparison", "--require-subagent-replay-comparison-evidence",
      "--require-subagent-replay-comparison-no-regression", "--require-tau-bench", "--require-tau-bench-pass",
      "--require-terminal-bench", "--require-terminal-bench-pass", "--require-workflow-proof-repair-execution",
      "--require-workflow-room-proof-repair-execution", "--require-workflow-room-proof-repair-execution-evidence",
      "--require-workflow-runtime-provider-conformance", "--require-workflow-runtime-provider-conformance-ready",
      "--require-workflow-runtime-provider-evidence", "--require-workflow-runtime-provider-ready",
      "--require-working-prototype-ready", "--strict-no-ui-prototype"
    ])
  }),
  "list": Object.freeze({
    aliases: Object.freeze(["ls"]),
    valueFlags: Object.freeze([
      "--agent-id", "--environment", "--limit", "--release-store", "--status", "--store"
    ]),
    booleanFlags: Object.freeze([
      "--full", "--json"
    ])
  }),
  "get": Object.freeze({
    aliases: Object.freeze([]),
    valueFlags: Object.freeze([
      "--id", "--release-store", "--store"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "report": Object.freeze({
    aliases: Object.freeze(["scorecard"]),
    valueFlags: Object.freeze([
      "--author-id", "--eval-store", "--generated-at", "--id", "--learning-artifact-plan-out",
      "--learning-materialization-out", "--learning-owner-id", "--learning-review-store", "--out", "--owner-id",
      "--regression-store", "--release-store", "--review-store", "--reviewer-id",
      "--shared-memory-lease-learning-materialization-out", "--shared-memory-lease-learning-plan-out",
      "--ship-cockpit-target-closure-latency-ms", "--store"
    ]),
    booleanFlags: Object.freeze([
      "--force-new-version", "--include-optional-learning-artifacts", "--json", "--materialize-learning",
      "--materialize-shared-memory-lease-learning", "--queue-learning-reviews", "--queue-reviews",
      "--save-without-review"
    ])
  }),
  "online-evals": Object.freeze({
    aliases: Object.freeze(["online-eval"]),
    valueFlags: Object.freeze([
      "--evaluated-at", "--evaluatedAt", "--id", "--max-observation-age-ms", "--maxObservationAgeMs",
      "--min-average-score", "--min-observations", "--min-pass-rate", "--minAverageScore", "--minObservations",
      "--minPassRate", "--out", "--policy", "--policy-id", "--release-store", "--required-tag", "--required-tags",
      "--run-store", "--store", "--tag", "--tags"
    ]),
    booleanFlags: Object.freeze([
      "--include-unpinned", "--include-unpinned-agent-observations", "--json", "--warn-on-stale"
    ])
  }),
  "online-eval-worker": Object.freeze({
    aliases: Object.freeze(["online-evals-worker"]),
    valueFlags: Object.freeze([
      "--actor", "--agent-id", "--environment", "--evaluated-at", "--evaluatedAt", "--every-minutes", "--every-ms",
      "--every-seconds", "--gate-id", "--id", "--interval-minutes", "--interval-ms", "--interval-seconds", "--limit",
      "--max-observation-age-ms", "--max-releases", "--maxObservationAgeMs", "--min-average-score",
      "--min-observations", "--min-pass-rate", "--minAverageScore", "--minObservations", "--minPassRate", "--now",
      "--online-eval-worker-run-store", "--out", "--policy", "--policy-id", "--promote-environment", "--promoted-by",
      "--promotion-gate-id", "--reason", "--release-store", "--required-tag", "--required-tags", "--run-store",
      "--schedule-id", "--status", "--store", "--tag", "--tags", "--target-environment", "--worker-run-store"
    ]),
    booleanFlags: Object.freeze([
      "--auto-promote", "--force", "--gate-promotion", "--include-unpinned", "--include-unpinned-agent-observations",
      "--json", "--no-attach-window", "--record-skipped", "--require-online-eval", "--warn-on-stale"
    ])
  }),
  "online-eval-worker-runs": Object.freeze({
    aliases: Object.freeze(["online-evals-worker-runs"]),
    valueFlags: Object.freeze([
      "--id", "--limit", "--online-eval-worker-run-store", "--schedule-id", "--status", "--worker-run-store"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "compare": Object.freeze({
    aliases: Object.freeze(["diff"]),
    valueFlags: Object.freeze([
      "--baseline", "--candidate", "--from", "--generated-at", "--out", "--release-store", "--store", "--to"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "history": Object.freeze({
    aliases: Object.freeze(["drift"]),
    valueFlags: Object.freeze([
      "--agent-id", "--environment", "--generated-at", "--limit", "--max-blocking-regressions",
      "--min-score-regression", "--out", "--release-store", "--store"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "alerts": Object.freeze({
    aliases: Object.freeze(["notify"]),
    valueFlags: Object.freeze([
      "--agent-id", "--alert-dispatch-store", "--alert-kind", "--cadence", "--dispatch-store", "--dispatched-at",
      "--environment", "--generated-at", "--limit", "--max-blocking-regressions", "--max-deliveries",
      "--min-score-regression", "--min-severity", "--out", "--release-store", "--severity", "--sink", "--sink-id",
      "--store"
    ]),
    booleanFlags: Object.freeze([
      "--dispatch", "--execute", "--json", "--send"
    ])
  }),
  "alert-dispatches": Object.freeze({
    aliases: Object.freeze(["dispatches"]),
    valueFlags: Object.freeze([
      "--alert-dispatch-store", "--delivery-id", "--dispatch-store", "--limit", "--plan-id", "--sink-id", "--status"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "a2a-trust-remediation": Object.freeze({
    aliases: Object.freeze(["agent-trust-remediation", "trust-remediation"]),
    valueFlags: Object.freeze([
      "--a2a-trust-recovery-store", "--actor", "--agent-trust-recovery-store", "--approval-id", "--approval-summary",
      "--approved-at", "--approved-by", "--channel", "--generated-at", "--id", "--out", "--owner", "--owner-id",
      "--priority", "--queue", "--queue-id", "--reason", "--recovered-a2a-trust-dispatch",
      "--recovered-agent-trust-dispatch", "--recovered-trust-dispatch", "--recovery-store", "--release-store",
      "--store", "--summary", "--team", "--team-id"
    ]),
    booleanFlags: Object.freeze([
      "--apply", "--approve", "--approved", "--execute", "--json", "--record"
    ])
  }),
  "a2a-trust-recoveries": Object.freeze({
    aliases: Object.freeze(["agent-trust-recoveries", "trust-recoveries"]),
    valueFlags: Object.freeze([
      "--a2a-trust-recovery-store", "--agent-id", "--agent-trust-recovery-store", "--environment", "--id", "--limit",
      "--mode", "--owner", "--owner-id", "--plan-id", "--priority", "--queue", "--queue-id", "--recovery-id",
      "--recovery-store", "--release-id", "--status", "--team", "--team-id"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "a2a-trust-recovery-rehearse": Object.freeze({
    aliases: Object.freeze(["agent-trust-recovery-rehearse", "trust-recovery-rehearse"]),
    valueFlags: Object.freeze([
      "--a2a-trust-recovery-store", "--agent-trust-recovery-store", "--generated-at", "--id", "--out",
      "--recovered-a2a-trust-dispatch", "--recovered-agent-trust-dispatch", "--recovered-trust-dispatch",
      "--recovery-id", "--recovery-store"
    ]),
    booleanFlags: Object.freeze([
      "--allow-missing-evidence", "--allow-unapproved", "--json"
    ])
  }),
  "a2a-trust-recovery-rollback-rehearse": Object.freeze({
    aliases: Object.freeze(["agent-trust-recovery-rollback-rehearse", "trust-recovery-rollback-rehearse"]),
    valueFlags: Object.freeze([
      "--a2a-trust-recovery-rehearsal", "--a2a-trust-recovery-store", "--action", "--action-id",
      "--agent-trust-recovery-rehearsal", "--agent-trust-recovery-store", "--at", "--generated-at", "--id", "--now",
      "--out", "--recovery-id", "--recovery-rehearsal", "--recovery-store", "--rehearsal", "--rehearsal-file",
      "--rehearsed-at", "--trust-recovery-rehearsal"
    ]),
    booleanFlags: Object.freeze([
      "--allow-missing-rehearsal", "--json"
    ])
  }),
  "a2a-trust-recovery-rollback": Object.freeze({
    aliases: Object.freeze(["agent-trust-recovery-rollback", "trust-recovery-rollback"]),
    valueFlags: Object.freeze([
      "--a2a-trust-recovery-rehearsal", "--a2a-trust-recovery-store", "--action", "--action-id", "--actor",
      "--agent-trust-recovery-rehearsal", "--agent-trust-recovery-store", "--approval-id", "--approval-summary",
      "--approved-at", "--approved-by", "--at", "--id", "--now", "--out", "--reason", "--recovery-id",
      "--recovery-rehearsal", "--recovery-store", "--rehearsal", "--rehearsal-file", "--rolled-back-at", "--summary",
      "--trust-recovery-rehearsal"
    ]),
    booleanFlags: Object.freeze([
      "--allow-missing-rehearsal", "--apply", "--approve", "--approved", "--execute", "--json"
    ])
  }),
  "a2a-trust-repair-policy-plan": Object.freeze({
    aliases: Object.freeze(["agent-trust-repair-policy-plan", "trust-repair-policy-plan"]),
    valueFlags: Object.freeze([
      "--agent-id", "--base-policy", "--base-policy-file", "--environment", "--generated-at", "--limit",
      "--max-groups", "--max-recommendations", "--min-recovery-max-age-ms", "--min-rehearsal-max-age-ms",
      "--min-reversals", "--min-rollbacks", "--min-severity", "--out", "--policy-file", "--release-limit",
      "--release-store", "--severity", "--store"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "a2a-trust-repair-policy-apply": Object.freeze({
    aliases: Object.freeze(["agent-trust-repair-policy-apply", "trust-repair-policy-apply"]),
    valueFlags: Object.freeze([
      "--actor", "--applied-at", "--approval-id", "--approval-summary", "--approved-at", "--approved-by", "--at",
      "--metadata-json", "--now", "--out", "--plan", "--policy-plan", "--reason", "--summary"
    ]),
    booleanFlags: Object.freeze([
      "--allow-empty-policy", "--apply", "--approve", "--approved", "--check", "--execute", "--json"
    ])
  }),
  "a2a-trust-repair-policy-rollback": Object.freeze({
    aliases: Object.freeze(["agent-trust-repair-policy-rollback", "trust-repair-policy-rollback"]),
    valueFlags: Object.freeze([
      "--a2a-trust-repair-policy", "--actor", "--application", "--approval-id", "--approval-summary", "--approved-at",
      "--approved-by", "--at", "--metadata-json", "--now", "--out", "--policy-application", "--reason",
      "--rolled-back-at", "--summary"
    ]),
    booleanFlags: Object.freeze([
      "--apply", "--approve", "--approved", "--check", "--execute", "--json"
    ])
  }),
  "promote": Object.freeze({
    aliases: Object.freeze([]),
    valueFlags: Object.freeze([
      "--actor", "--capabilities", "--environment", "--id", "--metadata", "--promoted-by", "--reason",
      "--release-store", "--store"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  }),
  "rollback": Object.freeze({
    aliases: Object.freeze([]),
    valueFlags: Object.freeze([
      "--actor", "--id", "--metadata", "--reason", "--release-store", "--rolled-back-by", "--store"
    ]),
    booleanFlags: Object.freeze([
      "--json"
    ])
  })
});
