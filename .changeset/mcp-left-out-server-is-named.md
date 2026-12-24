---
"@omega/cli": patch
---

Fixed: an MCP server that is not started because of a setting that is not valid, such as an `authHeader` that is no header name, is now named with that setting by `omega chat` and `omega mcp list`. It used to be missing without a word. The value is not shown. Scripts get the line on stderr.
