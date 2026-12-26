---
"@omega/cli": patch
---

Fixed: a message that you sent with Ctrl+S while Omega worked shows only what you typed when you open the chat again, export or share it, look at it with `/history`, or edit it. Three sentences that Omega had put in front of it for the model stood there as if you had written them. The transcript (`Ctrl+T`) lists such a message in the open chat too, so `e` there edits the message you chose; it took the one after it. What the model reads is the same as before.
