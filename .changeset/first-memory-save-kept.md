---
"@omega/memory": patch
"@omega/core": patch
"@omega/cli": patch
---

Fixed: saves that came close together while a memory file and its key were first created could be refused with "The memory file is encrypted and its key file is missing", and that record was lost. Such a save now waits for the key and is written. The same holds when two processes create the file together, and a key file whose creation was interrupted is used instead of refused. A key that is really missing is still an error, and no new key is made for an encrypted file.
