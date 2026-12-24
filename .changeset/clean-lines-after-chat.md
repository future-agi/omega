---
"@omega/cli": patch
---

Fixed: What is written after the full-screen chat stands on clean lines below it again: the closing lines, a crash message and the shell's prompt. They started in the input box and ran over the old text, because the terminal's cursor waits there for East Asian input. The same goes for the shell after Ctrl-Z, for the editor that Ctrl-G opens and for a chat as tall as the window. The stray `25h` or `1000l` in front of the closing lines is gone.

Fixed: In a terminal that shows a frame only once it is complete (synchronized output), a typed key could show late: the mark that ends the frame was held back for up to half a second. It now goes out with the frame.
