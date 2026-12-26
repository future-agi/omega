---
"@omega/cli": patch
---

Added: in `omega chat --fullscreen` you mark text with the mouse and it is copied when you let go. Two clicks take a word, a path or a web address, three the whole line, and when you drag to the edge the chat scrolls along. Lines that only the window has broken come out whole, and frames and the names of who speaks stay out. Below the message box stands `Copied`, or `Copied, if your terminal allows it` where nobody can know whether it arrived, for example over SSH. Ctrl+C with something marked on the screen copies it again and stops nothing. This works, like the wheel, also while Omega asks a question, and a click never answers one.
