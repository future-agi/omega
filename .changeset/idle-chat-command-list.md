---
"@omega/cli": patch
---

Fixed: an open chat no longer checks your plugins twice a second. The full-screen chat read its list of `/` commands from the disk every half second, also while nobody typed, and each time it checked every file of every plugin. Now it looks when you type. A new command of the project still appears without a restart, and a plugin is still checked each time it is used.
