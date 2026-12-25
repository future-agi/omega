---
"@omega/cli": patch
---

Fixed: `omega doctor` and `/doctor` called the command of a local MCP server missing, and `omega doctor` ended with exit code 1, when the program is a path below the server's `--cwd` folder. Such a server starts, and the check now passes.
