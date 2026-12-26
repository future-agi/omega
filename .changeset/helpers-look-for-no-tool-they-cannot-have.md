---
"@omega/cli": patch
---

Fixed: three small things around a team of agents. A helper no longer gets a search for tools that it cannot load, and it is told that it starts no agents of its own: before, a part such as "fan out to 1,000 agents" made it search again and again until it was stopped. "2 agents need you" now counts only agents that wait for you, such as for an answer, and no longer those that only failed. And when Omega finished the work itself while the plan of the agents stayed open, the line under the answer says that the agents did not finish their own plan; it said "failed".
