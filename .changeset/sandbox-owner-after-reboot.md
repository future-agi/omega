---
"@omega/core": patch
---

Fixed: on Linux, after a reboot, Docker sandboxes could stay locked for good, with "Allocation owner pid ... is live; nothing was changed." This happened when the process number of the server that made them now belonged to a process of another user, for example a system service. Omega now also compares when that process started, as it already did for a process of the same user, and the next server takes the sandboxes over with their files. A server that still runs keeps its sandboxes, also when it runs as another user.

Upgrade: nothing to change in code that uses `@omega/core`. On Linux, sandboxes that were refused with this message can be used or deleted again by a server of this version, unless the system hides the start times of other users' processes; then they stay refused.
