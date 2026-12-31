---
"@omega/core": minor
"@omega/cli": minor
---

Added: `omega chat` notices when it is stuck. When the same call fails in the same way for the third time, or a file goes back to a version that was already tried, the next request says so once and asks for another approach. When it changed files and the last test or build it ran still fails, its answer is sent back once before you get it. A turn that changes no file is never sent back.

`--no-finish-gate`, `OMEGA_FINISH_GATE=off` or `"finishGate": "off"` in the chat config turns all of this off. `"finishGate": "on"` also asks for a check after every code change that was not checked.

Added: `reliabilityGuard` for a run or a runtime, off by default, with `maxFinishReminders` (0 to 2), `repeatedFailureThreshold` and `remindUnchecked`. Its counts are in `RunOutput.metadata.reliability`.
