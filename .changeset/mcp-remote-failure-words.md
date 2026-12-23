---
"@omega/cli": patch
---

Fixed: a remote MCP server that does not answer says why. `omega mcp test`, `/mcp` and the chat's start said "failed to connect" for a wrong host, a machine without network, a retired address, a server that is busy or broken, and a page that is not MCP. Each now has its own words and a next step, and `omega mcp test` shows the address and the network's reason, as the chat did already. For a page that is not MCP the chat names only the host, no longer the whole address, which can hold a key.
