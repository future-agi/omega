---
"@omega/core": minor
"@omega/agent-harness": patch
"@omega/cli": patch
---

Fixed: in a run with a time limit, a tool call no longer outlives the run. Every call's limit is cut to `max(minToolTimeoutMs, remainingBudgetMs - finalizationReserveMs)`, so the run keeps time for its final answer; before, only `shell` and `python_session` did this, and the limit of `OMEGA_WALL_BUDGET_MS` did not reach the tools at all. A command that the deadline ended returns the output it had and says that a longer `timeoutMs` does not help. Once the time for the final answer has begun, a short command still gets up to 5 s, to save a result. When that time is near, a command's result and every result's metadata carry `timeBudget`, and the trace has one `runtime.budget_warning`. `clampToolTimeoutMs` and `toolTimeBudgetNotice` are exported for hosts with a loop of their own. A run without a time limit is unchanged.
