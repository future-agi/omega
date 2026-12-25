---
"@omega/studio-protocol": minor
"@omega/studio-ui": patch
---

Fixed: Studio's society board now notices that a run ended. A member still at work when a run was cancelled says Stopped, nothing is left to approve or to look at but what failed, and a run whose log has no end, for example after its process was killed, says that it stopped without an end. A member without a task no longer counts as stalled. Elapsed is right when a finished run is opened later, and an earlier event of a finished run no longer offers Pause, Stop or Steer. `SocietyBoardModel` has a new method, `end()`.
