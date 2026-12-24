---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: a memory file can be kept on a disk that has no symbolic links, such as a USB stick or an SD card with FAT, on Linux. Up to 1.9.3 every save there ended with an error. 1.9.4 saved there, but where all users of the computer can read the disk's files it then refused its own key file and could not open the memory again.

Many systems open such a disk in that way. Omega then makes no key file there, saves nothing, and names what to do: keep the memory on another disk, or give its key in `OMEGA_MEMORY_FILE_KEY`.
