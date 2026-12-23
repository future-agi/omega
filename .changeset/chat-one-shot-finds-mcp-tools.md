---
"@omega/cli": patch
---

Fixed: `omega chat "…"` can use your MCP servers when they bring more than 12 tools together. Such tools are not listed to the model one by one, it searches for the one it needs; in a one-shot chat that search was missing, so no MCP tool could be used at all. The interactive chat was not affected.
