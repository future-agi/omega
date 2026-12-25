---
"@omega/core": patch
---

Fixed: the append-only state files of the governed runtime open at any size. The promotion ledger, the society ledgers, the work queue log, the registries of managed sandboxes and machines, the realtime room state and the mailbox archive were each read as one text, so a start or a lookup failed once a file was too long for one text. That is from about 512 MB on, and later for some of the files when their text is not in Latin letters. They are now read line by line, in pieces of 1 MB.

Upgrade: nothing to change. The files keep their format, and a file that was too large to open opens as it is.
