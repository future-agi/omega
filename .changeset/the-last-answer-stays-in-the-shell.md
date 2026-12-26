---
"@omega/cli": patch
---

Changed: when you leave `omega chat --fullscreen`, your last question and the last answer stay in your terminal, above the line that says how to come back. Before, the whole conversation went away with the screen.

Fixed: when the full-screen chat is gone at once, for example because the computer ran out of memory or it was killed hard, your terminal is put right again: the shell's own screen, the mouse and the cursor are back, and the last answer stands there. Not on Windows.
