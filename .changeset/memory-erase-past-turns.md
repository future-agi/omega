---
"@omega/cli": patch
---

Fixed: `omega memory erase --user <id>` now also erases that user's local records of past chat turns (trajectories), from every project. `--dry-run` counts them first. Records of other users, and records that name no user, stay. With `--org-id` the user's stay too, because they name no organization, and the answer counts them. An erase by `--workspace-id` or `--sessions` with `--transcripts` takes the records of past turns of the erased sessions. A record written by this version names its project, and an erase leaves the records of another project. When the saved session itself names no project, or two, every record that names one stays, and the last line counts it. A record from an earlier version names none: when another project of the same folder has a session with the same id and user, or a chat of that name is open in the folder, it stays and the last line counts it. When the list of open chats (`~/.omega/live-sessions`) cannot be read, such a record stays too, because it may be an open chat's: the answer names the list (`openChatsUnread` with `--json`), and the command exits with 3. `--dry-run` shows it before anything is erased.

Fixed: `omega memory erase --transcripts` also finds the chat sessions in the state folder that `OMEGA_STATE_DIR` or `chat.stateDir` names, and `--verify-receipts` looks there too. In the folder that `OMEGA_CHAT_STATE_DIR` names, which every project uses, `--sessions` takes only the sessions of the current folder's project; the last line counts the others of that name and says how to erase them. With `--session-store` only the named store is erased. The last line counts the sessions that match in another store of the folder that was not erased, and records of past turns that one of them may have stay. When a file of such a store, or the config file that can name the state folder, cannot be read, those records stay, the answer names the file, and the command exits with 3.

Upgrade: run an erase that you made with an earlier release once more: with `--user` it takes that user's records of past turns too, and it finds the sessions in the state folder. Records of past turns of sessions that an earlier release erased by project or by name cannot be matched any more: delete their lines from `~/.omega/trajectories/trajectories.jsonl` by hand while no chat is open. A chat with a user id writes them to `~/.omega/trajectories/users/<user>-<hash>.jsonl` instead.

When a chat sent such records to a TrajectDB server, or one is set, the last line names the server's address: Omega cannot erase there, so ask whoever runs it. With `--transcripts` the last line also counts the shared pages and the tasks handed over with `/offload` or `/cloud` from the erased sessions, which stay. The exit status does not change for these.

Changed: `omega memory erase` exits with 3 when a file with records of past chat turns cannot be read or changed. The rest is erased, and the answer names the file (`trajectoryFilesFailed` with `--json`).

Upgrade: a script that treats every status but 0 as "nothing erased" should read 3 as "erased, but not everything". Repair or move the named file, then run the same erase again.

Changed: `omega memory erase --user <id>` exits with 0 when only records of past chat turns matched and were erased. It used to exit with 1. A `--store` file that does not exist still ends with 1, and nothing is erased.

Upgrade: a script that used 1 to learn that a user has no memory records should read `matched` in the `--json` answer.
