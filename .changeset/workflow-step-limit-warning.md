---
"@omega/core": patch
---

Fixed: a workflow with more rounds of steps than `maxSupersteps` allows (64 by default) now prints the warning `OMEGA_WORKFLOW_STEP_LIMIT` when a run or resume starts, with the step it stops at and the limit it needs. Before, the run failed only when it got there.
