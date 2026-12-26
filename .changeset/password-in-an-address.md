---
"@omega/memory": patch
"@omega/cli": patch
---

Security: a password inside an address, such as `postgres://user:password@host`, is hidden where Omega names a command. The user, the host and the path stay readable.
