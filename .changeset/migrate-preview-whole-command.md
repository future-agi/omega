---
"@omega/cli": patch
---

Fixed: `omega migrate detect`, `omega migrate apply --dry-run` and the migration wizard in chat show how each MCP server is started: the program, the names of its options, and the values that are known to be harmless, such as a package, a folder or a port. Other values read `[hidden]`. A word in the place of a package, script, host or model name is shown. `sh -c "…"` reads `sh -c [a script, not shown]`; the source file has the text. The wizard shows every server, and says how many other items it leaves out.
