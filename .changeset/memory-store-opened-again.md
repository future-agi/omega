---
"@omega/memory": patch
---

Fixed: a file memory store that is open keeps to its own folder also after another store was opened at the same path. When the folder of a memory file is replaced, for example by a restored backup, reads and saves of a store opened before are refused with `MEM_STORE_FILE_REFUSED` until it is opened again. Before, they were refused only until any store was opened at that path, and then used the new folder's records. The rollback of a dream writes the memory file only in the folder it started in.
