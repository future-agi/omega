---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Node 22, a server that runs managed agent tasks (`createAgentLoopExecutor`) no longer gets slower with every task that asks a member (`nested.run` in `buildTools`). Each such task left one `AsyncLocalStorage` switched on for the life of the process, and every later promise in that process paid for it: after 1,000 tasks, 20,000 empty promises took almost 5 seconds. Now all tasks share one, and the time stays the same from the first task to the last. The same goes for the other places that made one for each chat, deliverable index, browser session or deployment: a gateway bot that serves many people no longer gets slower with each new person. Node 24 did not get slower.

Upgrade: nothing to change. A server on Node 22 that you restart from time to time for this reason no longer needs it.
