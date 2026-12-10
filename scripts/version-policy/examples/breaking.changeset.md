---
"@omega/sdk": major
"@omega/core": major
---

Breaking: `runAgent` returns the run's `usage` as a required field, so a `RunResult` you build yourself must set it.

Upgrade: add `usage: { inputTokens: 0, outputTokens: 0 }` where your code builds a `RunResult`, such as a test double.
