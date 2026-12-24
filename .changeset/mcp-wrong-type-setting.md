---
"@omega/cli": patch
---

Fixed: `omega mcp list --json` lists every MCP server when the entry of one has a setting of a wrong type, such as `"args": null`. It used to end with an error and list none. The entry is read without that setting, as the chat does, and one line on stderr names the entry and the setting.
