---
"@omega/cli": patch
"@omega/core": patch
---

Changed: on Windows, file tools and commands treat a link in the open folder that leads to another computer like any other path outside the folder, and a program or script that comes from there asks before it starts. A folder that you open on a network share, and a share with a drive letter, work as before.
