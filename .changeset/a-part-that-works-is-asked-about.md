---
"@omega/cli": patch
---

Fixed: the chat asks again about two command lines of which a part works outside or from outside the open folder: moving a file into the folder (`mv ../report.txt .`, which leaves the old one in its place), and `touch` of a file that is there already.
