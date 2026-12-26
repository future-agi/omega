---
"@omega/cli": patch
---

Fixed: an error that nothing caught, for example in a timer, no longer leaves a chat at a terminal with a bare Node stack trace. The chat closes with exit code 1 as before, says what happened and prints the command that opens it again. Text that was not sent yet is there again after that.
