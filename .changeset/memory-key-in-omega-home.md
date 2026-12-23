---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: a memory can be kept on a disk that gives every file the same rights, such as a USB stick with FAT or a Windows disk with NTFS on Linux. Its key is then kept in your Omega home, in `memory-store-keys`, where other users of the computer cannot read it, and the memory opens again at the next start. When the disk is found under another path, Omega asks once whether you trust the folder.

A key file that an earlier version left beside such a memory is copied there once. The old file stays, and one line says how to delete it. A memory that came with a project you have not trusted is left as it is. When you take the disk to another computer, the message names the key file to bring along. A chat that cannot save now says why and what to do, not only "write failed".
