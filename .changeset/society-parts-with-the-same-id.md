---
"@omega/core": patch
---

Fixed: when a planner gives two parts of a plan the same id, both run. The second gets an id of its own, such as `subtask-1-2`, and `decompositionDiagnostics` says so with the new code `child-id-repeated`. Before, the second part was dropped, also when it was for another member. A part that waits for that id waits for each of them that comes before it.

Upgrade: nothing to change in code. `child-rejected-duplicate-id` is still in the type but is not reported any more.
