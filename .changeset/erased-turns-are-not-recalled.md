---
"@omega/cli": patch
---

Fixed: after `omega memory erase --user <id>`, no chat recalls the past turns of that user in the local `trajectories.jsonl` files, and after an erase with `--transcripts` none recalls those of the erased sessions, except records that the answer says may be of these chats. For a chat with a `--memory-store` of its own, name that file with `--store`. With `--user` this holds in every project, also when the user has no record in the memory you erase from. The records stay in their file. The last line of the answer says both, and `--json` adds `pastTurnsMarked`. When the file cannot be written, the answer says that a new chat can still recall them, and `--json` adds `pastTurnsNotMarked`. With `--org-id`, past turns are recalled as before, because they name no org.

Upgrade: after an erase by `--user` that you made with an earlier version, run the same erase again: it finds the past turns of the user also when no record is left. After an earlier erase by `--sessions` or `--workspace-id` the sessions are gone, so remove their records from the file yourself.
