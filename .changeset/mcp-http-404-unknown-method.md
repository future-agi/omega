---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: an MCP server over HTTP that answered a request it does not know with status 404 and the JSON-RPC error "method not found" (-32601), as MCP revision 2026-07-28 asks, was shown as a wrong address. Omega now takes it as the server's answer, so a server without tools stays connected and its session is kept. Every other 404 is handled as before.

Upgrade: nothing to change.
