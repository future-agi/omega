---
"@omega/cli": patch
---

Fixed: on Windows, `omega mcp login` now saves the login. Before, it always ended after the browser step with "saving this credential isn't supported on Windows in this release", and an MCP server's secret entered in chat could not be saved either. Omega keeps both in its home folder, checks with Windows that only you, SYSTEM and the Administrators can open the folder and the files, and follows no link there. It makes the rights of `.omega` in your user profile tighter when needed. A file with saved credentials that this Omega cannot read, because it is damaged or another version saved it, is kept: a chat goes on without it, saving and logout are refused, and `omega mcp list` and `/mcp` say so.

Changed: on Windows, `omega mcp login` refuses before it opens the browser, and says what to do, when `OMEGA_HOME` is on a network drive, on a drive without access rights such as a FAT stick, or in a folder that other people can open. Nothing changes on macOS and Linux.
