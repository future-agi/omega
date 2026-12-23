---
"@omega/core": patch
---

Fixed: an exported workflow run now has a top span. Its trace had only loose parts whose parent was never sent, so a tool that lists traces by their top span, such as Future AGI, showed no trace for a workflow, whether it ran in your own process or under `omega serve`. The top span is named `invoke_workflow <workflow id>`, runs from the workflow's start to its end, and is `OK`, `ERROR` with the redacted message, or unset for a run that was cancelled or is paused. A tool call that the cancel cut short is an error with its real duration. The spans of agent runs, eval suites and `traced()` do not change.

Upgrade: nothing to do. A dashboard that counts top spans now counts workflow runs too. Cost and token totals stay on the agent runs' spans, so sums do not change. The `workflow.failed` trace event of a cancelled run has `stopReason: "cancelled"`.
