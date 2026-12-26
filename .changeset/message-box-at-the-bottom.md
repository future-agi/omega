---
"@omega/cli": patch
---

Added: `/message-box` keeps the message box at the bottom while the chat scrolls above it, with the wheel, PageUp and PageDown. It switches at once, and the next chat opens the same way. `/message-box` again gives the scrolling back to your terminal; everything that was said meanwhile stands there then, once. Until now this was only `omega chat --fullscreen`, for one start. `/keys` names what the mouse does there, and how to mark text the terminal's own way.
