---
"@omega/cli": patch
"@omega/core": patch
"@omega/studio": patch
---

Security: on Windows, Omega starts its helper programs, such as git, only from your PATH.

Upgrade: programs on your `PATH` need no change. On Windows, to use a program from the project folder as an MCP server, a notification command or an editor, write its path, for example `.\tools\server.exe`.
