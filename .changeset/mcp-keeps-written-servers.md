---
"@omega/cli": patch
---

Fixed: `omega mcp add`, `edit`, `enable`, `disable` and `remove` no longer drop servers that were written into `~/.omega/config.json` by hand. An entry Omega does not understand stays as it is, and one line on stderr names it and says what is missing. When the file cannot be kept whole, nothing is written and the command exits 1.

Changed: `mcpServers` can also be the map from a name to its settings that Claude Code, Cursor and Gemini CLI use. Until now such a map was ignored without a word, and `omega mcp add` replaced it with a list. `omega mcp`, `omega doctor`, `omega run` and the chat now read it, so its servers start with the next `omega chat`, and their tools ask before they run unless the entry says `"trusted": true`. To keep one from starting, set `"enabled": false` or run `omega mcp disable <name>`.
