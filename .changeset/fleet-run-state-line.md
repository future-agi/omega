---
"@omega/cli": patch
---

Changed: `omega fleet invoke` says in one line on stderr how a run stands that did not end well or is not over, for example "Run conv_1 failed. See its steps with: omega fleet logs conv_1". For a run that is still working the line also says that calling again starts the work a second time, unless both calls have the same `--idempotency-key`. The same is said when the start gets no answer. Standard output and the exit codes are the same as before, except that with `--stream` on a terminal the closing line now names the run's real status.
