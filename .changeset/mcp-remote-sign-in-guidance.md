---
"@omega/cli": patch
---

Fixed: a remote MCP server that asks for a sign-in now leads you to it. When a server added by address answered 401, `omega mcp test`, the chat start and `/mcp reconnect` told you to "update the key it uses", although the entry has no key, and `/mcp list` still said `auth ok`. They now say that the server needs you to sign in and name the command, `omega mcp login <name>`, also when a saved sign-in is missing or over. `omega mcp test` shows `sign-in needed` or `signed in` on its auth line (its `--json` `failure` is `needs-oauth` in this case, no longer `needs-key`). `omega doctor` names the servers that wait for a sign-in or whose key variable is not set, and `omega doctor --online` asks each remote server. An entry you added by address is no longer asked for the key of a catalog connector with the same name.
