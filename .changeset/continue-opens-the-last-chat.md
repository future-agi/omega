---
"@omega/cli": patch
---

Fixed: `omega chat --continue` opens the chat that was open when the window closed. After `/new`, `/fork`, `/rewind` or `/resume` it opened the chat that the window was started with, although the last line on the screen promised the other one.
