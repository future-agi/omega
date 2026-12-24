---
"@omega/core": patch
---

Fixed: closing `McpStdioClient` now really stops a local MCP server. With a server started by `docker run -i`, or one that keeps a connection open after its input ends, `omega mcp test` and a one-shot `omega chat "<prompt>"` printed their result and then never returned to the shell. The client now ends the server's input as well, kills a server that is still there 4 seconds later, on Windows stops the programs the server started too, and does not wait for output that a leftover program still holds. A container whose program ignores the stop signal (one that is not started with `docker run --init`) can still stay up.

Upgrade: nothing to change. A server that needs longer than 4 seconds to save its work after its input ends is killed.
