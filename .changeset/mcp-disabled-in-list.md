---
"@omega/cli": patch
---

Changed: `"disabled": true` in an entry of the `mcpServers` list in `~/.omega/config.json` now keeps that server from starting, as other tools read it. Omega 1.9.0 ignored the setting and started the server. To have it start again, remove the setting or run `omega mcp enable <name>`.
