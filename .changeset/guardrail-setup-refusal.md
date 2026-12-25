---
"@omega/cli": patch
---

Fixed: these setup mistakes are no longer sent as crash reports: an agent file with a `block` guardrail that nothing checks (`omega run`, `omega simulate` and the other commands that take your agent file), `omega worker` or `omega model smoke` without a model endpoint or a model, `omega worker` without the key of the chosen provider (for `--provider vertex`, without a service account or a Google Cloud project), and `omega learning feedback-from-trace` or `feedback-from-trace-trend` with a trace file that holds none of the traces. What these commands print and their exit code stay the same.
