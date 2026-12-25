---
"@omega/cli": patch
---

Fixed: on a slow connection the usage events of an open chat are sent while it is open, not only when it is closed. A batch that fails is tried again after pauses that grow, and each event counts once. The end of a chat does not wait for it, and `omega telemetry off` stops it as before.
