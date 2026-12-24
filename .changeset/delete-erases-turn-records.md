---
"@omega/cli": patch
---

Fixed: `/delete confirm` also erases the local records of the session's past turns (`trajectories.jsonl`), which held what you asked in each turn, and `/delete --all confirm` those of every session it removes. The receipt says how many are gone. Records of other sessions, other projects and other users stay; so do records whose session, user or folder name is masked or cut, and the receipt counts them, because they may be another session's. New records also name their project. Those an earlier version wrote do not: they stay and are counted when another project of the same folder has saved a session of that name, when another running chat has one open there, or when the list of open chats or the saved sessions cannot be read. Records that name a deleted session in another folder stay and are counted too. The erase also reaches a file behind a symbolic link. Records already sent to a TrajectDB server stay there.
