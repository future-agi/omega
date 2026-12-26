---
"@omega/memory": patch
---

Fixed: erasing many memories one after another no longer gets slower with each one. An erase looked through the whole change history again for everything that had been erased before.
