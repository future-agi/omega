---
"@omega/cli": patch
---

Changed: while `omega chat --no-tui` starts at a terminal, its waiting line names the MCP servers that have not answered yet, for example `loading chat tools 12s | waiting for MCP server docs`. Before, it said only "MCP, browser, and local tool inventory", so a server that never answers held the start for 30 seconds without a name. How long it waits is unchanged, and so is piped and `--json` output.
