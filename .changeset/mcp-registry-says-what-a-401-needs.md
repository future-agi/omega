---
"@omega/core": patch
---

Fixed: `connectAndRegisterMcpServer` says what to do when a server answers 401. The error was only "MCP HTTP request failed with status 401."; it now also names the server and says to pass a key or access token as `authToken`, or that the one you passed was not accepted.

Upgrade: nothing to change. The error message still starts with the same words, and the error's class and status are the same.
