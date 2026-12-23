---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: on a disk that gives every file the same rights, such as many USB sticks, the message about a memory key file that other users can read no longer advises `chmod 600`, which changes nothing there. It says that nothing is lost and how to open the memory: start Omega with `OMEGA_MEMORY_FILE_KEY="$(cat <key file>)"`, or move the memory and its key file to an ordinary disk.
