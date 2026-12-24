---
"@omega/cli": minor
"@omega/core": minor
---

Added: chat offers the model `<server>_mcp_resources` for an MCP server that has resources, and `<server>_mcp_prompts` for one that has prompts, to list and read them. The server must answer `tools/list` for this; an empty list is enough. A server without any adds nothing to a request, also when it declares them, and one that announces them later gets the tool from your next message. The two never count towards the 12 server tools above which chat keeps server tools behind `tool_search`. When they bring all server tools together above 12, only these two wait behind it. In `@omega/core`, every MCP client has `getServerCapabilities()`: what the server declared when it connected; it is an optional method of `McpClient`.

Upgrade: nothing to change. Each of the two adds its description to every request (up to 12 server tools together, see above) of a chat with such a server; leave them out with `"disabledTools": ["mcp_resources", "mcp_prompts"]` in that server's entry.
