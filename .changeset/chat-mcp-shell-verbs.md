---
"@omega/cli": patch
---

Fixed: `/mcp remove <name>` in the chat names the command that removes a server, `omega mcp remove <name>`, and what to type to only switch it off. It answered "/mcp accepts only --json". `/mcp test`, `/mcp login` and `/mcp logout` name their shell command in the same way, and any other word after `/mcp` gets the list of what `/mcp` takes. With `--json` the shell command is in `commandError.next.shell`; the other fields stay as they were.
