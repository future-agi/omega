---
"@omega/core": minor
"@omega/cli": patch
---

Added: a society `workerExecutor` call receives `pauseTimeout`, which pauses the member's `perSubtaskMs` budget (not the run's wall clock) while the member waits on a person, such as a tool approval card. A model-backed member's budget pauses the same way while `memberApproval.approveTool` decides.

Fixed: in chat, a society member's approval card no longer counts toward the member's 60 s timeout, and when the member is stopped its open or queued card is withdrawn, so it no longer blocks the cards and the fallback that come after it.
