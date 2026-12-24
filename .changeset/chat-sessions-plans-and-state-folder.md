---
"@omega/cli": minor
---

Added: more ways to branch, continue and store a chat.

- `/fork [session-id] [turn]` forks a session at an earlier turn, and `/retry --replace` removes the last answer before it asks again.
- `/new --carry` shows a short brief of the current session, and `/new --carry --brief <text>` starts a new session with the brief you give.
- `/plan adopt <session>` and `/new --adopt-plan <session>` take over the saved plan of another session. Plan steps can name the steps they wait for with a `- depends on:` line.
- `/add-dir --write <path>` lets the file tools write in one more folder for this session.
- `chat.stateDir` in `~/.omega/config.json`, or `OMEGA_STATE_DIR`, keeps the chat state of all projects under one folder outside the repositories. `/state` shows the folder in use, and `/state move` copies the saved chats of the project's `.omega` folder there, one by one, and keeps the originals. The answer says how many were copied and names what was not: a chat whose name another chat there has, the full text of long tool outputs, what a link brings from outside the project, and files the folder has already, such as the saved memory.
