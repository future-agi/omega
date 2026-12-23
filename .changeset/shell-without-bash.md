---
"@omega/core": patch
---

Fixed: a shell command on a system without bash, such as a fresh Alpine Linux, now says that bash is missing and how to install it (`apk add bash`), after the bare "spawn bash ENOENT" it showed before.

Upgrade: nothing to change. The error text still starts with "spawn bash ENOENT".
