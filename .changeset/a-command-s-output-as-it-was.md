---
"@omega/core": patch
"@omega/cli": patch
---

Changed: what a command prints reaches the model as it was, up to the length that one answer of a command may have. In a longer output only lines that are exactly the same and directly behind each other are joined, and a progress line that writes over itself is shown in its last state. A mark says how much is left out and on which lines, and the whole output is saved in a file that the model can read.

Upgrade: nothing to do. If your program calls `collapseTerminalProgressAndRepeats`, lines that differ in a number or a name now stay.
