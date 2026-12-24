---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: the Python client and the VS Code extension now also obey the telemetry part of managed settings: `telemetry.enabled: false` turns them off, and `telemetry.posthogHost` is the host they send to. A managed file that is there but cannot be read counts as off on every surface, also when it is a folder or a pipe or larger than 512 KiB. Without managed settings nothing changes.
