---
"@omega/cli": patch
---

Changed: the chat takes less processor time while an answer streams. With `OMEGA_TUI_BIDI` not switched on, which is the default, it no longer splits each piece of text into characters for right-to-left ordering only to put it back together. What is shown does not change.
