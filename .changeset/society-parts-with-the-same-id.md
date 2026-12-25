---
"@omega/core": minor
---

Fixed: when a planner gives two parts of a plan the same id, both run, unless another entry rejects one of them, for example for an unknown role or as a repeat of the same work. The second gets an id of its own, such as `subtask-1-2`. `decompositionDiagnostics` reports it with `child-rejected-duplicate-id`, as before: `subtaskId` is the id the planner wrote, and the new optional field `runsAs` is the id the part has instead. Before, the second part was dropped, also when it was for another member. A part that waits for that id waits for each of them that comes before it.

Upgrade: if your code reads `child-rejected-duplicate-id` as a dropped part, look at `runsAs`: when it is set, the part is in the plan under that id, unless another entry rejects that id.
