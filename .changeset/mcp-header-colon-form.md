---
"@omega/cli": patch
---

Fixed: `omega mcp add` and `omega mcp connect` keep a header written as `--header "Authorization: Bearer <key>"`. The form with a colon, which vendors' pages and other MCP clients use, was dropped without a word: the server was added without its key and then refused every request. The form `--header Name=value` works as before, the in-chat `/mcp add` reads both, also with a blank in the value when it stands in quotes, and a header without a name is now reported instead of silently left out.
