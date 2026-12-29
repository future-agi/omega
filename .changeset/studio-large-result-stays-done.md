---
"@omega/studio": patch
---

Fixed: a run that has finished well is no longer called Failed because Studio's own copies of its result are too large. It keeps its end and its result, and a step whose value was too large to keep again says so and what to do: write it to a file and return the file's path. An agent's answer is always kept whole, so the next message of a chat goes on from what the agent really said.
