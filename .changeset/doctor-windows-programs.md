---
"@omega/cli": patch
---

Fixed: on Windows, `omega doctor` and `/doctor` find the program of an MCP server when its entry leaves out the extension, such as `node` for `node.exe` or `npx` for `npx.cmd`. They reported it as not on PATH, and `omega doctor` ended with exit code 1.
