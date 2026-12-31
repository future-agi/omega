---
"@omega/cli": patch
---

Fixed: when a window of fewer than 64 columns was made wider, as when a phone is turned, the whole chat was printed again. What stands in the terminal stays there now. Where the narrow window had cut rows off, only the last messages are drawn anew, and a line says that Ctrl+T shows the whole chat.
