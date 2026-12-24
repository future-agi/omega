---
"@omega/cli": patch
---

Fixed: the first remote MCP server of a chat no longer fails with "rejected its credential" when `~/.omega` can be read by others, as older versions created it. Omega makes the folder private before that server asks for its key. Before, it did so only after the failure, so the next chat worked.
