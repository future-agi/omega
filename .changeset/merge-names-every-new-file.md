---
"@omega/cli": patch
---

Fixed: `/merge-task` tells the merge turn every new file of a background task by name, and the turn can read them in the checkout of the task until it ends. New files stood there only as a folder, and that folder could not be read, so they were easily left out. Binary files are left to the command that Omega prints after the turn, which puts them in place byte for byte. When the checkout is gone, the turn is told what is left, and which patch holds the rest.
