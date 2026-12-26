---
"@omega/cli": patch
---

Changed: `omega mcp list`, `omega mcp test`, the line that `omega mcp add` or `connect` prints for an address, and the messages in chat about a server's command or address show the program, the names of its options and the values that are known to be harmless. Other values read `[hidden]`. A word in the place of a package, script, host or model name is shown. `omega mcp list --json` keeps its fields and values, and `omega mcp get <name>` prints the entry, both with credentials hidden.
