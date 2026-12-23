---
"@omega/cli": patch
---

Fixed: `omega migrate` no longer shows or writes into the project a credential from an MCP server's command, arguments or URL: the preview, `--json` and `.omega/mcp.json` name only the program or the host. Credentials inside hook commands and permission rules are masked too, and `.omega/mcp.json` is readable by its owner only.
