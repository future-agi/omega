---
"@omega/cli": patch
---

Fixed: `omega mcp list`, `omega mcp get` and `omega mcp test` no longer print a key that stands in an argument or in the address of a server, for example the password in a database address. It is shown as `[redacted]`. The names, the state and the fields of `--json` stay the same, and the servers keep working with their keys.
