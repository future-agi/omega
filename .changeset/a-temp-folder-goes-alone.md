---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: when a chat ends, Omega deletes the temporary folder of its commands more carefully. A folder that keeps changing stays where it is, in the system's folder for temporary files.

Upgrade: nothing to do.
