---
"@omega/cli": patch
---

Fixed: two MCP servers that give a tool of the same name, such as `my mail` and `my_mail` with a tool `send` each, no longer stop a chat from starting. The first server keeps the name, only that tool of the other server is left out, and one line at the start names both servers. What you turn off for one of the two, with `/mcp disable` or in its settings, stays on for the other. When two tools of a chat have one name for another reason, the start says so in plain words and how to go on.
