---
"@omega/core": minor
---

Fixed: `runNamedTeam` and the `team_run` tool run every part the planner made, also when there are more than 20. Before, the run stopped after 20 parts and ended as `partial`. With `maxConcurrentSubtasks` above 1, a plan whose parts wait for each other also runs as planned; before, it was replaced by one general part.

Added: `leftOutParts` in the result of `runNamedTeam`, and of `team_run`, names each planned part that was left out because it repeats another, in one sentence with the part that runs for both.

Changed: the same team and task can make many more model calls and cost more. Each planned part is one member call, with no highest number: a plan of 150 parts in long sentences that differ only by a name made 4 model calls in 1.9.0 and makes 152 now. With short sentences, 1.9.0 ran some of the parts.
Upgrade: to bound a named team, pass `limits: { maxSubtaskRuns: 20 }`, which stops it after 20 parts as before. The run is then `partial`, and its answer names the parts that did not start.
