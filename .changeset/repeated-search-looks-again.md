---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `@omega/core` answers a repeated call of one of Omega's own reading tools with "unchanged since the prior call" only when that is true. Before, the second identical call of `find_files`, `file_search`, `workspace_search` or one of the `omega chat` status tools in a run got that answer without a new look, also when another program had changed the files. A model that waited for a file, or checked for one that a program outside Omega writes, was told that nothing had changed. Now the tool runs again: the same result gives the same short answer as before, with the same fields, and another result is given in full. The result is also given in full when the request that the model answered with the repeated call no longer held the earlier one (after many long results, a compaction or a fresh start), because the short answer refers to it.

Upgrade: nothing to change. A repeated call of these tools now takes as long as a first one, and a host sees it start and finish: `onToolExecutionStarted` and `onToolExecutionSettled` run, and the trace has `tool.started` and `tool.finished` beside `tool.repeat_suppressed`. A tool of your own with `repeatPolicy: "reuse-until-mutation"` is still answered without running; declare `idempotent: false` on it if its answer can change from outside.
