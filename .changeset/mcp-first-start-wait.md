---
"@omega/cli": patch
---

Fixed: the first start of an `npx`, `uvx` or `docker` MCP server, which downloads it, no longer fails as `timed out` after 10 seconds. `omega mcp test` and `/mcp add` wait up to a minute for a local server; a server with a URL keeps the 10 seconds. A tool call to a local server may take 2 minutes in `omega chat`, `omega run` and `omega worker` instead of 30 seconds, so a browser step or a test run can finish. When a server is still not ready 30 seconds after the chat starts, the note says that it may still be downloading and which command waits longer.
