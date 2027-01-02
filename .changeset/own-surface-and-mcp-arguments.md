---
"@omega/core": patch
"@omega/memory": patch
---

Security: `surface` and a `tools/call`'s `arguments` are read as the caller's own. A polluted
`Object.prototype` could name the surface of a trajectory whose caller named none, hide every stored
trajectory from an unfiltered `listTrajectories`, supply the surface of a recalled trajectory episode,
and hand the memory MCP server's `tools/call` an argument object — a tenant included — that no caller
sent.
