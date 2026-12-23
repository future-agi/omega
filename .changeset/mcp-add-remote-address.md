---
"@omega/cli": patch
---

Fixed: `omega mcp add <name> https://…` adds a remote server. Without `--transport` or `--url` the address was saved as a local command, and the server failed with "command not found". The short flags of the same line in other tools (`-t`, `-H`, `-s`, `-e`) and `--transport stdio` are read too, as long as they stand before the server's command; `-t` used to become the server's name. An address that ends in `/sse` also tries the older SSE transport when no `--transport` is given, an address without `https://` is refused with the full one instead of being saved, and after adding a server without a key Omega names the command that signs in. The in-chat `/mcp add <name> https://…` works the same way.
