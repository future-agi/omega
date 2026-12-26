---
"@omega/core": minor
---

Added: `OmegaSpendAttemptSettlement.providerReportedUsd`, the charge OpenRouter reported for a completed call. A call on your own provider key has none, because OpenRouter then reports only its fee.

Upgrade: nothing to change. The field is optional, and what a spend ledger charges stays the same.
