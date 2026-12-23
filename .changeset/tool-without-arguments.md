---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a tool without arguments (from an MCP server, a learned skill or a saved workflow) no longer makes a local model server refuse every request with "properties must be an object". Its schema now goes out with an empty `properties` object on Chat Completions connections.

Upgrade: nothing to change.
