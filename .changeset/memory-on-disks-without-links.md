---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: a memory file can be kept on a disk that has no symbolic links, such as a USB stick or an SD card with FAT, on Linux. Before, every save there ended with an error.

Many systems open such a disk so that all users of the computer can read its files. Omega then does not make a key file there, saves nothing, and names what to do: keep the memory on another disk, or give its key in `OMEGA_MEMORY_FILE_KEY`.
