---
"@omega/cli": patch
---

Security: `omega run` and `omega worker` follow the managed settings for MCP servers, as `omega chat` does. One line on stderr names each server that is not started and the rule.

Upgrade: when managed settings block an MCP server that an agent needs, `omega run` and `omega worker` do not start it, and the agent's tool from that server is missing. To use the server, have the administrator allow it in the managed settings.
