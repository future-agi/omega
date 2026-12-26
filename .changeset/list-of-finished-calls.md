---
"@omega/core": minor
---

Added: `finishedCallsText(messages, maxChars)` in `@omega/core` returns the list of the finished calls in messages you are about to remove from a history, with a short, masked form of their arguments. Put it in the message that takes their place, so that the model does not do those steps again. Without room for the names it is one line that counts the steps by tool.

Upgrade: nothing to change.
