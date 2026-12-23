---
"@omega/core": minor
---

Added: report cached input tokens in run usage. `ManagedModelUsageRecord` and `ManagedModelSpendSettlement` have three new optional fields, `cacheReadInputTokens`, `cacheWriteInputTokens` and `cacheWrite1hInputTokens`, filled from what the provider reported. They are parts of `inputTokens` and are never added to it or to `totalTokens`. They are left out when the provider reports no cached tokens or reports more than the input. The settlement a spend ledger passes to `onSettle` has the same counts as `cachedInput`.

Upgrade: nothing to do. The fields are new and optional, and records written before stay as they are.
