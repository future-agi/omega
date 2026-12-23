---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `omega run --mcp config`, and `loadOmegaMcpServers` in `@omega/core`, read a `config.json` that Windows PowerShell or Notepad saved with a byte order mark or as UTF-16. Before, they stopped with "is not valid JSON, so its MCP servers cannot be read".

Upgrade: nothing to change. No exported name or type is different.
