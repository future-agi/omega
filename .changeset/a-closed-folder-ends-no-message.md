---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when a command was to write a file in a folder that your account may not enter, such as `/root`, the whole message ended with "Message failed. Use /model to choose another model." as soon as you had answered the question, with Yes or with No. Now the answer counts and the work goes on. Where the commands of the chat can write only in the open folder, Omega does not ask at all and says why, as for other places outside.
