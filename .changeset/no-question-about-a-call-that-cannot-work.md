---
"@omega/core": patch
"@omega/cli": patch
---

Changed: the chat no longer asks about a file change that cannot work, such as deleting or moving a file that is not there, replacing a text that the file does not hold, or a move onto a file that exists. The model gets the error at once and can correct the call.
