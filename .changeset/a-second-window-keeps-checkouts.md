---
"@omega/cli": patch
---

Fixed: closing one window of a chat no longer removes the folder of a background task that another open window has. A task that runs in another window is not resumed or cancelled here, and Omega says where it runs. The work of a window that was killed stays until it is saved.
