---
"@omega/core": patch
"@omega/agent-harness": patch
"@omega/cli": patch
---

Fixed: the checks of a long conversation no longer miss the message in which the user changed the task. The confidence check and the compaction summarizer shorten a long goal in its middle instead of cutting off its end, where the user's newest message is, and the answer check of a conversation of more than 20 messages also gets the user's newest messages from before those, not only the first one.

Upgrade: nothing to change. A `metacognition` port of your own from `@omega/core` gets the same length of goal as before, with its middle left out instead of its end.
