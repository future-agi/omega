---
"@omega/cli": patch
---

Fixed: after `/delete confirm`, the past turns of that chat in `trajectories.jsonl` are no longer recalled in any chat. Their records stay in the file, as the answer says. Not covered: a chat that you deleted with an earlier version, so remove its records from the file yourself; records that are only on a TrajectDB server or beside another `--memory-store`; and what the project memory has saved of the chat, which `/delete` leaves as it is.
