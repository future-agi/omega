---
"@omega/cli": patch
---

Fixed: when a vendor refuses the key of the first request and `omega chat` goes on, the status line no longer says "retrying 0/1". It names a count only once a retry is used up.
