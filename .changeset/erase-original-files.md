---
"@omega/cli": patch
"@omega/studio": patch
"@omega/studio-protocol": patch
---

Fixed: `omega memory erase` and `POST /studio/v1/memory/erase` also erase the original PDF, image or recording that an ingest saved in `.omega/media-vault`. Until now the memory went and the file stayed, and nothing said so. A file goes with the last memory that uses it. While another memory uses it, or that cannot be ruled out, it stays: the answer says why, the receipts of its memories read `verified: false`, and the command ends with 3. So does an erase of a memory whose file is in no vault that is read, such as one saved with `--vault`. Receipts and answers have the new field `mediaFiles` with counts and reasons; it does not name a file, because the name is the hash of the content. An erase of memories without such a file answers as before.

Upgrade: a program that checks the answer of `POST /studio/v1/memory/erase` against a closed list of fields must allow `mediaFiles`. The files of memories that an earlier version erased are still in `.omega/media-vault`: delete those you do not need.
