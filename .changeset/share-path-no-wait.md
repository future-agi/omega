---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: on Windows a command that names a folder on another computer no longer waits before it runs or asks.

Upgrade: nothing to change; a path written as `//?/C:/...` now asks first.
