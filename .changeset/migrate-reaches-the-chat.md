---
"@omega/cli": patch
---

Fixed: after `omega migrate apply` (and `/migrate` in the chat) the next chat really has your setup. Before, it reported success, but the MCP servers and your personal instructions went to files the chat never reads.

- MCP servers are added to your own Omega settings and start with the next chat. A server you already have there stays as it is. A server that is named by a file in the folder is added switched off, with the command to turn it on.
- Personal instructions from Claude Code, Codex, Gemini CLI, Cursor, Windsurf and OpenCode go to `~/.omega/AGENTS.md`, which every chat reads as your own. They are no longer copied into `OMEGA.md` of the project, where git sees them.
- Gemini CLI, Claude Desktop and VS Code are found too, as well as Windsurf's and OpenCode's own settings folders. A settings file that is broken is named with the line to correct.
- The arguments of a server and the path of its address, where keys often stand, are no longer printed or written into the project folder: you see the program or the host. You are told which servers had a key that Omega recognizes and where it is now, and for which servers a value was read from your shell. For a server that is named by a file in the folder, no value from your shell is written anywhere.
- When two places name a server alike, your own one comes before the one of the folder, and the one left out is named.
- The result says what is only noted and not in use: the model, hooks, permissions and commands.
- `omega migrate rollback` takes the servers out again, except the ones you changed since.
