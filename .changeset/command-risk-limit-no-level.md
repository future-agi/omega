---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `autoApproveMaxRisk` with a value that is no level, such as `"medium"`, `"High"` or a number, now counts as `"low"`, the strictest level, in every sandbox with `commandApproval` and in `omega code-worker chat --profile`. Before, such a value held no line back. The reason of a held line names the value and the four levels, and `omega code-worker chat` names them once on stderr when it starts.

Upgrade: if lines that ran before are now held, your `commandApproval.autoApproveMaxRisk` is not one of the levels of `@omega/core`. Set `"low"`, `"moderate"` (the default), `"high"` or `"critical"`. Commands use `"moderate"` where tools use `"medium"`.
