---
"@omega/cli": patch
---

Fixed: `omega setup` no longer ends with "Not ready to chat" and exit code 1 when a model is connected and only the project's sandbox cannot run on this computer. `omega init` writes such a project on Windows without Docker. At a terminal it now says that shell commands are refused in this project, how to change that, and the command that starts the chat, and exits 0. `omega setup --json` and a run without a terminal still exit 1.
