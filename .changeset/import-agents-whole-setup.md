---
"@omega/cli": patch
---

Fixed: `/import agents` in the chat brings over the whole setup of the other tools on your computer.

- It also finds Claude Desktop, VS Code, Windsurf and OpenCode, with their folders on Windows, macOS and Linux.
- Settings with comments, a trailing comma or a Windows encoding are read. A file that is really broken is named, with the line and column to correct, instead of being passed over.
- References such as `${NAME}`, `${env:NAME}`, `${NAME:-default}`, `{env:NAME}` and `${workspaceFolder}` work in the servers it brings in; before, a server received the text `${NAME}` as its key. The bearer variable and headers of Codex servers come along too.
- A server that is switched off in the other tool is brought in switched off and is not started. Servers that Claude Code keeps for another project stay out.
- It says which servers had a key written in their settings or got a value from your shell, and where it is now; which variables are still missing, and how to set one.
