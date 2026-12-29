---
"@omega/core": patch
---

Fixed: on Windows, and on some file systems mounted from it, an audit entry that was saved is reported as saved when the system refuses the sync of its folder (`EPERM`). Before, the caller heard that nothing was saved and could record the decision twice. Every other error is still one.
