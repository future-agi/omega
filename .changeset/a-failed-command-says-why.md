---
"@omega/cli": patch
---

Fixed: When a command failed, the rows below the answer and the list of steps showed its last three lines, which often only follow from the reason. They now begin with the first line that says why, such as `Error: Cannot find module …`, and show its last lines when none does.
