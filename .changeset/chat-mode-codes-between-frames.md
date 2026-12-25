---
"@omega/cli": patch
---

Fixed: when the chat starts, or a list that uses the mouse opens, the codes that switch on paste, keyboard and mouse reporting no longer land in the middle of a frame that a slow terminal has taken only in part. There they could cut a color or cursor code in two and leave stray characters such as `[>1u` on the screen. They now wait until the terminal has the whole frame, at most one second.
