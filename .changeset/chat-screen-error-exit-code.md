---
"@omega/cli": patch
---

Changed: a full-screen chat at a terminal that has to close because of a display error now always ends with exit code 1. Some of these errors ended with exit code 0 before. Exit codes of line mode, `--json` and piped chats stay as they are.

Upgrade: a script that starts the full-screen chat and reads its exit code now sees 1 after such an error. Treat it as a failure; the chat itself is saved, and the printed command opens it again.
