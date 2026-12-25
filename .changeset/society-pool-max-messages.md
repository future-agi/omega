---
"@omega/core": patch
---

Fixed: with `maxConcurrentSubtasks` above 1, `runSociety` and `runNamedTeam` now stop at `termination.maxMessages` at the same subtasks as at 1 when members send no messages of their own. Before, a wave started every member before any had sent its delegation message, so with `maxMessages` 1, 2 or 3 and a width of 4, all 4 members ran and the run said `completed` with no `terminatedBy`. A started subtask whose delegation is not yet sent now counts against the budget until it is sent, or until the subtask settles without sending one, so the next dispatch waits for room. A wave that members' own messages, such as an ask, still take past the budget now sets `terminatedBy: "maxMessages:<n>"`, even when every subtask completed and the status is `completed`; under `runSocietyTree` that node's `terminationReason` is then `terminated: maxMessages:<n>` while it still succeeds. Width 1 is unchanged, and so is a wave with room in its budget.

Upgrade: with `maxConcurrentSubtasks` above 1 and a `termination.maxMessages` smaller than the plan needs, fewer members run than before and the status can be `partial`; raise `maxMessages` to at least the number of subtasks to run them all. A caller that reads `terminatedBy` as "the run did not finish" should read `status` instead.
