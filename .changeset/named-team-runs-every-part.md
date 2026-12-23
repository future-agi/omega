---
"@omega/core": minor
---

Fixed: `runNamedTeam` and the `team_run` tool run every part the planner made, also when there are more than 20. Before, the run stopped after 20 parts and ended as `partial`. With `maxConcurrentSubtasks` above 1, a plan whose parts wait for each other also runs as planned; before, it was replaced by one general part.

Added: `leftOutParts` in the result of `runNamedTeam`, and of `team_run`, names each planned part that was left out because it repeats another, in one sentence with the part that runs for both.

Upgrade: nothing to change in code. A named team with a plan of more than 20 parts now makes one member call for each of them; pass `limits: { maxSubtaskRuns: 20 }` to stop at 20 as before.
