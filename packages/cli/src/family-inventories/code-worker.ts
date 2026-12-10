import type { FamilyCommandInventory } from "../family-command-lines.js";

/**
 * The `code-worker` family's command inventory — the ONE list `omega code-worker --help` and
 * `omega help --all` both render (OMEGA-QA-021).
 *
 * Lifted verbatim from the family help, which was the fuller and more current of the two:
 * `help --all` advertises itself as "the complete command reference" while carrying its own
 * hand-maintained copy, so it listed fewer commands than the family's own help did, and the two
 * had already drifted on flags. Prose that is not a command line stays in the family help; this
 * file is the command list, and nothing else.
 */
export const CODE_WORKER_COMMANDS: FamilyCommandInventory = {
  family: "code-worker",
  lines: [
  { usage: `omega code-worker chat --task "..." [--sandbox-root .] [--confine-shell auto|required|off] [--profile terminal-profile.json] [--out run.json] [--trace-out trace.json] [--store .omega/delegated-work.json] [--no-forge-tools] [--forge-tools-in-process] [--forged-tool-store forged-tools.json] [--forge-governed|--no-forge-governed] [--json]` },
  { usage: `omega code-worker continue --task "..." [--sandbox-root .] [--store .omega/delegated-work.json] [--json]` },
  { usage: `omega code-worker repl [--sandbox-root .] [--confine-shell auto|required|off] [--repl-out .omega/code-worker-repl-session.json] [--save-repl-record] [--json|--jsonl] < turns.txt` },
  { usage: `omega code-worker status [--sandbox-root .] [--server http://127.0.0.1:8787] [--recent 4] [--check] [--json]` },
  { usage: `omega code-worker brief [--sandbox-root .] [--server http://127.0.0.1:8787] [--out .omega/code-worker-brief.json] [--save-case-file] [--check] [--json]` },
  { usage: `omega code-worker answer-supervisor-ask <mailboxSessionId> --answer "..." [--question-delivery-id delivery] [--mailbox-store .omega/agent-mailboxes.json|--server http://127.0.0.1:8787] [--store .omega/delegated-work.json] [--json]` },
  { usage: `omega code-worker proof [--sandbox-root .] [--server http://127.0.0.1:8787|--store .omega/delegated-work.json] [--out .omega/code-worker-proof.json] [--proof-release-evidence-out evidence.json] [--prototype-readiness-out .omega/no-ui-prototype-readiness.json] [--require-no-ui-prototype-ready] [--require-repl-session] [--bench-dashboard .omega/bench-dashboard.json] [--benchmark-top5-priority-plan .omega/bench-dashboard.top5-priority-plan.json] [--benchmark-top5-priority-run-next-receipt .omega/bench-dashboard.top5-priority-run-next.receipt.json] [--benchmark-env-file .env] [--benchmark-omega-cli packages/cli/dist/index.js] [--benchmark-score-ladder-run-chain-receipt .omega/bench-score-ladder-run-chain.receipt.json] [--benchmark-score-ladder-cycle-run-receipt .omega/bench-score-ladder-cycle-run.receipt.json] [--benchmark-score-loop-run-next-receipt .omega/bench-score-loop-run-next.receipt.json] [--benchmark-score-loop-run-chain-receipt .omega/bench-score-loop-run-chain.receipt.json] [--benchmark-score-loop-repair-chain-receipt .omega/bench-score-loop-repair-chain.receipt.json] [--benchmark-score-loop-repair-cycle-run-receipt .omega/bench-score-loop-repair-cycle-run.receipt.json] [--benchmark-score-loop-repair-cycle-compare-receipt .omega/bench-score-loop-repair-cycle-compare.receipt.json] [--benchmark-score-loop-cycle-run-receipt .omega/bench-score-loop-cycle-run.receipt.json] [--require-benchmark-ready] [--require-benchmark-leaderboard-ready] [--agent-orchestration-receipt .omega/agent-orchestration.receipt.json] [--dispatch-run-eval .omega/dispatch-run.eval.json] [--worker-pool-eval .omega/worker-pool.eval.json] [--worker-recovery-execution .omega/worker-recovery-execution.json] [--require-realtime-speech --speech-provider audio-compatible --speech-base-url url --speech-api-key-env OMEGA_SPEECH_API_KEY] [--speech-provider-conformance .omega/speech-provider-conformance.json] [--require-speech-provider-conformance-ready] [--require-patch-integration] [--require-patch-lifecycle] [--learning-out .omega/code-worker-learning.json] [--release-server http://127.0.0.1:8787] [--release-server-api-key-env OMEGA_RELEASE_API_KEY] [--save-proof-record] [--check] [--json]` },
  { usage: `omega code-worker eval [latest|recordId] [--sandbox-root .] [--server http://127.0.0.1:8787] [--mailbox-session-id session] [--minimum-score 0.9] [--check] [--json]` },
  { usage: `omega code-worker mailbox-run <mailboxSessionId> (--mailbox-store .omega/agent-mailboxes.json|--server http://127.0.0.1:8787) [--to omega-code-worker] [--store .omega/delegated-work.json] [--max-deliveries 1] [--watch --poll-ms 1000 --max-idle-polls 3] [--json]` },
  { usage: `omega code-worker daemon <mailboxSessionId> (--mailbox-store .omega/agent-mailboxes.json|--server http://127.0.0.1:8787) [--to omega-code-worker] [--recovery-preflight [--apply-recovery --save-recovery-record]] [--poll-ms 1000 --max-idle-polls 60|--forever] [--json]` },
  ]
};
