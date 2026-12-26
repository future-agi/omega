---
"@omega/cli": minor
"@omega/memory": patch
---

Fixed: what somebody says in `omega chat --user <id>` now reaches only chats with the same `--user`. Before, the notes Omega keeps by itself (action episodes, playbooks, results of `/dream`, lessons from failed tools), `/schedule` tasks, the shared society brain, and trajectories in a shared `--memory-store` folder could bring a user's words into a chat without `--user` in the same project. Records an earlier release stored are covered too: the store compares the user a record names before any step of a search, also before the model is asked to choose memories. Conventions saved with `/correct` stay shared by the project, and the up-arrow history of typed lines stays shared by the machine account.

A program that uses `@omega/memory` or `@omega/core` reads its stores as before; only the chat leaves records out by user. In a terminal, `omega memory list` and `omega memory search` without `--user` name the user of each record, and the search says how many records of named users it could not search. A script reads the same text on stdout as before, and that count on stderr; `--json` has the user of each record. `/forget` says how many matching records of named users it leaves.

Fixed: `verifiablyDeleteMemories` and `omega memory erase` verify on the first pass when one record of the set holds another's text inside a longer one. `omega memory erase --user <id> --transcripts` also erases the user's local trajectories, which held the text of each turn, and keeps the turns other chats record while it runs. Its last line names what stays, such as chat sessions and records of past turns saved under a masked user name because the id looks like a key.

Upgrade: a chat with `--user` keeps its words for that user, and a chat without `--user` no longer uses them. To see or erase such records from outside that user's chats, run `omega memory list --user <id>` or `omega memory erase --user <id>`. Nothing changes if you never use `--user`.
