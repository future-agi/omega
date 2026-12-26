---
"@omega/cli": patch
---

Fixed: an open full-screen chat no longer asks the disk for scheduled tasks every two seconds. The tasks wait in memory, and the file and the trust of the folder are read again when one is due. What another window leaves behind when it is killed in the middle of a scheduled run is now named within half a minute instead of two seconds.
