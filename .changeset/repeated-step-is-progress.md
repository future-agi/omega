---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an agent that does the same step for many different things, such as one mail to each customer with a tool that always answers "Email sent.", no longer starts over after seven steps and does finished steps a second time. The stall check of `RuntimeContextManager` compared only the answers of the tools. Now a successful call with arguments that were not used before in the attempt counts as progress, also when its answer reads the same. The same call with the same answer, and a run that only fails, still count as no progress.

Upgrade: `stallTurns` keeps its meaning and its values. A run that calls a tool with something new each time, such as a counter, a time stamp or a search for other words that finds nothing, no longer ends by the stall check: its turn, token and cost limits end it. The `full` profile allows many turns, so set `maxTurns` or a cost limit where that matters.
