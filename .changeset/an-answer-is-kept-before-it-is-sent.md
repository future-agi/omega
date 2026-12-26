---
"@omega/cli": patch
---

Fixed: when `omega serve` stops in the very moment it takes an answer for a Python agent, the run is not left waiting behind that answer. The answer is kept with the run before the agent gets it, so Continue carries the run on.
