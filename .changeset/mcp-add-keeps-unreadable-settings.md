---
"@omega/cli": patch
---

Fixed: `omega mcp add` no longer erases your settings when `~/.omega/config.json` (or the project's `.omega/chat.config.json`) cannot be read. It used to replace the whole file with the new server and report success. Settings files saved by Windows PowerShell or Notepad, as UTF-16 or with a byte order mark, are now read: `config.json`, `chat.config.json`, `models.json`, `providers.json`, `hooks.json`, `.omega/agents/*.json`, themes, key bindings, and the files `omega migrate` imports. When such a file has a typing error, `omega mcp add` and `omega features set` leave it as it is and name the line, the column and the fix, and `omega mcp list` says so instead of "No MCP servers configured". An empty file still counts as no settings.
