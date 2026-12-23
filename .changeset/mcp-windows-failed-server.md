---
"@omega/cli": patch
---

Fixed: on Windows, a local or remote MCP server that did not start no longer ends the chat with `Private file path is not safe.` The chat opened only when every configured server worked, and `omega mcp test` and `/mcp list` printed that line in place of the reason. The server is now listed with the reason and the next step, the other servers load, and the chat opens.
