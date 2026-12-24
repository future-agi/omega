---
"@omega/memory": patch
---

Fixed: what dreaming keeps beside a memory file (receipts, undo copies and the notes of a running dream) is used only in the folder that the memory store was opened in. When that folder is replaced or removed while the store is open, reading or changing these files is refused with `MEM_STORE_FILE_REFUSED` until the store is opened again, as for the memory file itself. An erase that could not clean them there fails with `MEMORY_DREAM_RECEIPT_SCRUB_FAILED`.
