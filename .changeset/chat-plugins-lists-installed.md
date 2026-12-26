---
"@omega/cli": patch
---
Fixed: `/plugins` in chat now lists the installed plugins: id, version, whether each can run, its MCP servers and prompt commands, and anything its manifest declares that Omega does not load. It showed only three general rows before. `/plugins list` works too, and `/plugins --json` has the same rows as `omega plugins list --json` under `installed`. The list says that it is what the next start of the chat loads, because a plugin that changed or was removed runs on in the chat that started it. When the list of installed plugins is damaged, `/plugins` names the damage and the file, and `/plugins --json` has it as `installedDamage`.
