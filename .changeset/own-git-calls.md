---
"@omega/cli": patch
"@omega/core": patch
---

Security: Omega's own git calls run only your own programs, in nested repositories too.

Upgrade: nothing to change. The git calls `@omega/core` makes for a society's member copies and for its sandbox checks do not fetch a missing object from a remote, and making a member copy starts no hook.
