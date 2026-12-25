---
"@omega/core": minor
---

Fixed: each member of a named team now gets the whole task as background to its own part, in `context.wholeRequest` of the `executeMember` input. Before, a member saw only the part the planner wrote for it, and answered that the data was missing when the planner had not copied it. The text says that only the member's own part is the thing to do.

Upgrade: an `executeMember` that passes `context` on to the member needs no change, and each member's prompt grows by the length of the task. One that passes only `objective` should also pass `context.wholeRequest`. A task longer than half of the planner model's context window is cut in the middle, and the text says so. When a member runs on a model with a smaller window than the planner, shorten `context.wholeRequest` for it.
