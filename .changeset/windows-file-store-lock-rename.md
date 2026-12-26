---
"@omega/core": patch
---

Fixed: Retry transient Windows file-store lock acquisition rename errors twice, within the existing acquisition wait budget. A persistent filesystem error still fails the operation, and the staged directory is cleaned up when acquisition fails.
