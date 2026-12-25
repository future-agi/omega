---
"@omega/cli": patch
---

Fixed: leaving a chat no longer loses the work of a background task. When the model had already given its last answer, `/exit` dropped it although it was paid for; now the chat first saves it, which takes up to three seconds in line chat and one second in full screen. In full screen, a task that was still running was cancelled, and its separate working copy was removed with only a patch of its changes kept; now `/resume-task` goes on with it in the next session, in the same working copy, as it already did in line chat.
