---
"@omega/cli": patch
---

Fixed: when two runs of one thread wait, "continue" or an answer for the older run is refused, and nothing runs. The refusal names the newer run and what to do. With a LangGraph release that Omega was not tested with, this holds as well, and there a newer run that failed before its first step counts too: start a new run then.
