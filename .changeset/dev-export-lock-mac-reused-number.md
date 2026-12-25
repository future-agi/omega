---
"@omega/cli": patch
---

Fixed: on macOS, `omega dev --token-file` could refuse with "locked by a live or unverified owner" after an earlier `omega dev` had ended without cleaning up, when its process number now belonged to a process of another user. It now compares when that process started, as it already did for a process of the same user, and goes on.
