---
"@omega/cli": patch
---

Fixed: Docker Compose containers that a background task started no longer keep running after the task's folder is gone. `omega chat` now stops them before it deletes the task's worktree: when you cancel or merge the task, when you quit the full-screen chat, and when it removes the old worktrees of earlier chats. Containers of any other project are never touched, and Docker is only asked when the task ran a command. `/cancel-task` on a task that was started with `--tries` now also stops a follow-up that is at work in it, and stops every attempt before it waits for anything.

Upgrade: to keep a stack running after its task, have the task start it with a project name of your own, `docker compose -p my-stack up -d`. Stopped containers and their volumes are kept, and the chat prints the command that removes them. When its output is not a terminal, it writes this to stderr.
