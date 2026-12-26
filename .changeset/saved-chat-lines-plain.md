---
"@omega/cli": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Changed: a command that opens a saved chat again keeps the chat's id whole for your shell. This is the line a chat ends with, `/status`, a failed message of a script, `omega runs list` and Studio's Runs page. An id that is more than one plain word stands in quotes, so a chat that you named yourself opens too; one that no quotes keep stands as `SESSION`. Ids that Omega makes, such as `chat-<id>`, look as before.
