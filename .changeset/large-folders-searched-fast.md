---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Linux without a mount namespace, such as Ubuntu 24.04 as it comes, the result of a command in a chat is there seconds after the command's end, also when `~/.omega` or `~/.config/gcloud` holds a million files. The chat searches such a folder for changes with the system's `find` (GNU findutils 4.9 or later), which leaves at least half of the processor cores free; where that is missing, it looks itself, for as long at most. On a computer with fewer than four cores that takes ten seconds at most; 1.3 million files took under four seconds on two cores. With four cores or more it takes five seconds at most; the same files took under two seconds on sixteen, and 100,000 files about 0.2 seconds. The first commands after a start of the computer can reach the limit sooner. Files near the top, such as credentials and settings, are looked at first. A folder there that can be entered but not listed, a path that is too long, or a link to the home folder no longer stops commands. Where not all of a folder was searched, stderr says so once in the chat.
