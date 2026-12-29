---
"@omega/core": minor
---

Added: `CrewTaskError.completedTasks`, the results of the tasks that finished before a crew failed. Before, a failure in the last task lost the output of the earlier ones, which were already paid for. Logging the error does not print them.

Upgrade: nothing to change in a program on `@omega/core`. The errors are thrown as before and carry one more property.
