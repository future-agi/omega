---
"@omega/cli": patch
---

Fixed: when a command fails, the usage data now says why, as one word from a fixed list (for example a missing file, a missing key or a refused key), with the HTTP status when there is one. The text of the error is never sent. That holds for `omega chat`, `omega setup`, `omega doctor` and the checks of `omega eval`, `omega bench` and `omega release` too. `omega subagent replay` and `omega delegated-work from-subagent` with an id that does not exist, and `omega run` with a spec that is not valid, are no longer counted as crashes. What the commands print and their exit codes are unchanged.
