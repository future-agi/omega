---
"@omega/cli": patch
---

Fixed: `omega memory erase --sessions <name> --transcripts` takes only the chats of the project it runs in, also when a linked `.omega`, or a linked folder in it, makes two projects save their chats in one place. A chat of the same name of the other project stays, and the last line names it. Chats that name another project but were started in this folder, such as those started with `--project`, go as before; the erase now counts them, on the screen or on stderr, and with `--json` as `sessionsNamingOtherProjects`. `--session-store <path>` still takes every chat of the name in that store. A folder whose name looks like a key is saved masked: a chat of the other project from such a folder is not told apart in the project the link leads to, and goes as before.
