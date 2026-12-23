---
"@omega/core": patch
---

Changed: a society member's answer that says it ran something ("I ran the tests, all 14 passed") now needs a successful call of a tool that can run something behind it. Before, any successful tool call was enough, so a member that had only listed a directory could report a test run and its subtask counted as done. A tool marked `readOnly: true` no longer backs such a claim, unless its name says that it runs something (`run_tests`, `run_query`) or that it queries (`query`, `read_query`, `bigquery`), which backs a claim of a query only; neither does a write by Omega's own file tools. The subtask then ends `degraded`, with a reason that names the calls the member did make. A tool that is not marked `readOnly` counts as before.

Upgrade: only for `runSociety` with `memberTools`. If one of your tools is marked `readOnly: true` and does run something, but its name does not say so, give it a name that does (such as `run_checks`) or leave `readOnly` off. `checkExecutionClaims: false` still turns the check off.
