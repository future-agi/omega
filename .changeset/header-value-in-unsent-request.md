---
"@omega/core": patch
---

Fixed: when a request cannot be sent because a header value is not valid, such as a key with a line break in it, the error shows `[redacted]` in place of the value.
