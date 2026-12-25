---
"@omega/cli": patch
---

Changed: outside git, and in a home folder that is a git repository, a command waits only so long while the chat saves the files for `/rewind`: about half a second in the home folder, about five seconds elsewhere. A cloud folder that does not answer no longer freezes the screen. In a very large folder a checkpoint can hold fewer files than before; `/rewind` leaves every file that it does not hold as it is, and names it. A file that a tool names, such as the one it writes, is held in any case, up to 8 MB. A line that only prints, such as `ls` or `printf`, needs no checkpoint.
