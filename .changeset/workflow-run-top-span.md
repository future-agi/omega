---
"@omega/core": patch
---

Fixed: an exported workflow run now has a top span. Its trace had only loose parts whose parent was never sent, so a tool that lists traces by their top span, such as Future AGI, showed no trace for a workflow, whether it ran in your own process or under `omega serve`. The top span is named `invoke_workflow <workflow id>`, runs from the workflow's start to its end, and is `OK`, `ERROR` with the message `run failed`, or unset for a run that was cancelled or is paused. A tool call that the cancel cut short is an error with its real duration. The spans of agent runs, eval suites and `traced()` do not change.

Upgrade: nothing to do. A dashboard that counts top spans now counts workflow runs too. Cost and token totals stay on the agent runs' spans, so sums do not change. The error text of a failed workflow stays in the process, as the prompts and tool output it can quote do. With content capture on (`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`, or `OMEGA_FI_CAPTURE_CONTENT=true` for Future AGI) it is the top span's message, redacted and cut. The `workflow.failed` trace event of a cancelled run has `stopReason: "cancelled"`.
