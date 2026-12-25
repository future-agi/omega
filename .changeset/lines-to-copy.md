---
"@omega/cli": patch
---

Fixed: a command that Omega shows for copying holds the name of a model, an MCP server, a run or a file only when every shell reads it as it is written. Otherwise a word in capitals stands there, such as `ollama pull MODEL` or `omega mcp login NAME`, and the text beside it gives the name. Folders with spaces stand in double quotes, which work in sh, cmd and PowerShell; before, some stood in single quotes, which cmd does not know. For a project's provider whose address holds such a character, the `omega providers confirm` line says where to read the address.
