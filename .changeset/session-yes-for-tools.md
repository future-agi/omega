---
"@omega/cli": patch
---

Fixed: "session" on the card of an MCP tool now lasts for the session. Omega asked again at the next call of most MCP tools, although the card offered "session". The answer covers that tool with those arguments. It ends when you close Omega, with `/clear`, `/new` or `/resume`, and when the server is connected again or changes a tool. `/approve` lists these answers, and `/approve clear` ends them.
