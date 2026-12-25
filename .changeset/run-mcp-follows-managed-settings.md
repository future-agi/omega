---
"@omega/cli": patch
---

Security: `omega run` and `omega worker` start only the MCP servers of `~/.omega/config.json` that managed settings allow, as `omega chat` does. Rules such as `mcp.allowManagedOnly`, `mcp.allowlist` and `mcp.denylist` had no effect there. One line on stderr names each server that is not started and the rule.

Upgrade: when managed settings block an MCP server that an agent needs, `omega run` and `omega worker` no longer start it, and the agent's tool from that server is missing. To use the server, have the administrator allow it in the managed settings.
