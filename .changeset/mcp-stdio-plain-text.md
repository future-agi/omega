---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: A local MCP server that prints plain text to its standard output, such as a start-up banner, now connects and works. One such line ended every request with "Invalid MCP JSON-RPC message". The text is left out. If the server then stops, Omega shows, masked, the first line that names an error, or else the last whole line it printed. It looks at the last 8,000 characters of that text, and after more than 200 lines without a message at the first 200 and the last one. A program that prints text but never answers, such as a web server, is now reported when the time limit ends, 60 seconds in `omega mcp test` and 30 seconds when a chat starts, with what it printed; it failed at once before.

Upgrade: with `McpStdioClient` in `@omega/core`, `onLog` now also receives these lines, as `{ level: "info", logger: "stdout", data }`. Between two messages these are the first 200 lines, and the last one if the server stops. To keep only the server's log messages, ignore entries whose `logger` is `"stdout"`. A message that is cut off, or more than 16 MB of text while a request waits, still fails the requests in flight.
