---
"@omega/core": patch
---

Fixed: when `defineCrew` runs a task again because its answer missed the schema or the guardrail, the prompt lists the tool calls that the rejected attempts finished and that may have had an effect outside, in at most 4,000 characters. Before, the new attempt did not know of them and did them again.

Upgrade: nothing to change.
