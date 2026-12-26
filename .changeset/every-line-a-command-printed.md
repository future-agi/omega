---
"@omega/cli": patch
---

Fixed: A step opened with Ctrl+O, its copy, the search in the list of steps and Ctrl+T had only the shortened output that the model reads, so lines that look alike were nowhere to be seen. They now have every line that the command printed, also of a very long output. Keys stay hidden as before.
