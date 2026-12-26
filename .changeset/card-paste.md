---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a paste never approves anything. A paste that held only a line break counted as Enter, so with `once` highlighted on an approval card it ran the command. This holds for every approval card (commands, file changes, plans, plugin and MCP tools, browser sign-in), for the tool list of an MCP server and for the form an MCP server asks you to fill in. What you paste at an approval card is kept for your next message.
