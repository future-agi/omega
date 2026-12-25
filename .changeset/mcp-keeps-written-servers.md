---
"@omega/cli": patch
---

Fixed: `omega mcp add`, `edit`, `enable`, `disable` and `remove` no longer drop servers that were written into `~/.omega/config.json` by hand. An entry Omega does not understand stays as it is, and one line on stderr names it and says what is missing. When the file cannot be kept whole, nothing is written and the command exits 1.

Changed: `mcpServers` can also be the map from a name to its settings that Claude Code, Cursor and Gemini CLI use. Until now such a map was ignored without a word, and `omega mcp add` replaced it with a list. `omega mcp`, `omega doctor`, `omega run` and the chat now read it, so its servers start with the next `omega chat`, and their tools ask before they run unless the entry says `"trusted": true`. To keep one from starting, set `"enabled": false` or run `omega mcp disable <name>`.

A script is not held up by a server from such a map. With `omega chat -p`, `--json` or piped input, one that does not start or does not answer within 5 seconds is named in one line on stderr, and stdout and the exit status stay as they were. When the model calls a tool of such a server and nobody is there to approve it, the script ends as it does with a server from a list. `omega run --mcp config` goes on after 5 seconds in the same way, unless the agent needs one of the server's tools. A local server from a list has 30 seconds to start there, as before. The first full-screen chat after the update names the servers that now start, once.
