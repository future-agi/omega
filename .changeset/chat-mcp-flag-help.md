---
"@omega/cli": patch
---

Fixed: `omega chat --help` says what `--mcp <name>` does: nothing. It said that the flag selects one MCP server, but every enabled server has always started. The flag is still accepted, so older scripts keep running. `omega mcp disable <name>` leaves a server out.
