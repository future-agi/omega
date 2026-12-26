---
"@omega/cli": patch
---

Fixed: on Windows, when the file with your saved MCP keys may not be used, for example because other people can open it, the chat, `omega mcp test` and `omega doctor` now say so and what to do. Before, they reported the key as missing.
