---
"@omega/cli": patch
---

Fixed: `omega mcp add <name> example.com/mcp`, an address without its `https://`, is saved as a local command that can never start. Nothing said so. The server is still saved as typed, with the same output and exit code, so scripts go on; on stderr Omega now says that it reads like a web address and prints the line to add the remote server. A program that exists, also one below `--cwd`, `--transport stdio` or a `--` before the command brings no such line. In the chat, `/mcp add` adds nothing then and shows the line.
