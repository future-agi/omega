---
"@omega/core": minor
"@omega/cli": patch
---

Added: opt-in deep verify mode (`verifyMode: "deep"`, `OMEGA_DEEP_VERIFY=1`) enabling shell-probed executable contract verification, `PidBudgetController.remainingDeadlineMs` deadline gating, and monotone counterexample rollback via `workspaceTransactions` (failing closed without unlinking unsnapshotted files when a checkpoint is truncated).

Upgrade: `buildContractRepairPrompt` adds an optional third `rolledBackCheckpointId?: string` parameter; existing two-argument callers remain compatible and require no changes unless surfacing the restored checkpoint notice.
