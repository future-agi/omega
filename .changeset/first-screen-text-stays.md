---
"@omega/cli": patch
---

Fixed: what you type right after `omega chat` opens no longer disappears when the chat has finished loading. It was lost when an earlier chat had left an empty or unsent line behind. Such an unsent line is now kept too: press ↑ to bring it back.
