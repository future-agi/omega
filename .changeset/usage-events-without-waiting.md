---
"@omega/cli": patch
---

Fixed: when Omega's home is on a slow network drive, the screen of an open chat could stand still for a moment every 30 seconds. That moment is much shorter now, because the chat no longer waits until its usage events are written to the drive.
