---
"@omega/cli": minor
"@omega/memory": patch
---

Changed: what somebody says in `omega chat --user <id>` reaches only chats with the same `--user`. This holds for what Omega notes by itself (action episodes, playbooks, results of `/dream`, lessons from failed tools), for `/schedule` tasks and for past turns in a file that several users share. Records of an earlier release that name a user are covered too. The shared society brain in Omega's home directory is read by every chat that uses it; a chat with `--user` writes nothing to it. Conventions are shared by the project: what is saved with `/correct` or `/learn`, and in line mode a line that begins with `Remember`, `Always`, `From now on`, `Going forward` or `In this project`.

`/forget` in a chat without `--user` says how many matching records of named users it leaves. A playbook that Omega made of a forgotten task goes with it; when it is made of another person's task too, `/forget` counts it and does not show its words. The model's `forget` tool does the same. `/dream status` and `/dream history` with `--json` show no text of another user, and `/dream rollback` does not undo a dream that changed another user's memories: it names the command that does.

A program that uses `@omega/memory` or `@omega/core` reads its stores as before: only the chat leaves records out by user.

Upgrade: to see or erase the records of a user from outside that user's chats, run `omega memory list --user <id>` or `omega memory erase --user <id>`. Nothing changes if you never use `--user`.
