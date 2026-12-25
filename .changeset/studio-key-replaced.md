---
"@omega/cli": patch
---

Fixed: when `omega dev` replaces the project's Studio key because others could read the key file, it says so, and that older links stop working. On a drive that keeps no file rights it says that each start makes a new key, and names `OMEGA_STUDIO_TOKEN` as the way to keep one.
