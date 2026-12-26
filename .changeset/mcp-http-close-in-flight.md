---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a remote MCP server that accepts a connection and never answers no longer holds things up for half a minute. `omega mcp test` ends after its 10 second limit instead of about 30 seconds. The full-screen chat loads a late server's tools when it answers; a tool whose name the chat already uses stays with its server, and a message says so. From then on `/mcp` shows what the server did last, not the state of the start.

Fixed: `McpHttpClient.close()` and `McpAutoClient.close()` end the requests that are still waiting for an answer, which reject with `MCP HTTP connection was closed.` Before, they went on until their own timeout.

Upgrade: with `@omega/core`, a request that is in flight when you call `close()` on an HTTP client now rejects. Wait for its result before you close the client if you need it.
