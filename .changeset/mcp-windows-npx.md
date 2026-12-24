---
"@omega/core": patch
---

Fixed: on Windows, `McpStdioClient` now starts servers whose command is a `.cmd` or `.bat` file, such as `npx`, `npm` and `pnpm`, so `omega mcp add filesystem npx -y @modelcontextprotocol/server-filesystem .` works there. Before, each of them failed with `spawn npx ENOENT`. Every argument reaches the server as you wrote it, spaces and special characters included. A local server also gets `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `ProgramFiles` and `ProgramFiles(x86)`, so npx uses your usual cache and a browser server finds the installed browser.

Upgrade: nothing to change. On Windows an argument for a `.cmd` or `.bat` server cannot hold a line break; the client refuses it.
