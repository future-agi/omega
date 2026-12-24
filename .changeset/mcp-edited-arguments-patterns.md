---
"@omega/core": minor
"@omega/studio": patch
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: when a person edits the arguments of an MCP server's tool before approving the call, Omega no longer runs the `pattern` and `patternProperties` rules of that tool's schema, just as for the call itself; the server that wrote them checks its own input. This holds in Studio, in the approval form an MCP client shows and in `omega interrupts resolve --edit`. The rest of the schema, such as types, required fields, lengths and number limits, is still checked before the call runs.

Upgrade: nothing to do for a server that checks its input. The schema of an MCP server's tool in a Studio interrupt now carries the annotation `"x-omega-patterns": "server"`. The patterns of your own tools are checked as before.
