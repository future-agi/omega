---
"@omega/core": patch
---

Fixed: writing a promotion decision to a ledger file, and listing the ledger, holds up the program far less when many decisions are there already. Each time, the whole file was parsed again, and before a new decision every earlier one was verified again. Now only what was added since the last time is, and everything again when the earlier part of the file has changed. The entries that `list()` of a file-backed ledger returns are frozen.
