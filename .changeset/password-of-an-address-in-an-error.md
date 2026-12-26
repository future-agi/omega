---
"@omega/studio-adapter-bridge": patch
---

Fixed: when a deployed Python agent fails with an error of a library that names only the password of an address in its environment, such as `DATABASE_URL`, the log of the deployment now shows `[REDACTED]` in its place. `omega dev` did so already. The password in `password=...` of a connection string is hidden too, and one that stands escaped in its address.
