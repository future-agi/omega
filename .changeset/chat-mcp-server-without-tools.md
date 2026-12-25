---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: chat showed an MCP server that offers only resources or prompts as "failed to connect" when it did not know the request `tools/list`, so its resources and prompts could not be used. Such a server is now connected when it does not declare tools, also with `omega mcp test`, `omega mcp tools` and `/mcp add`. A server that declares tools and cannot list them is still shown as failed, with its reason.

Upgrade: nothing to change. In `@omega/core`, the error of a request that an MCP server refused has the server's JSON-RPC code as `rpcCode`.
