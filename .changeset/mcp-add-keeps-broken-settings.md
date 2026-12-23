---
"@omega/cli": patch
---

Fixed: `omega mcp add` no longer replaces your Omega settings when that file cannot be read. One missing comma in `~/.omega/config.json` was enough to lose the model, the other servers and everything else in it. Now nothing is written, and the message names the file to correct. A file saved with a byte order mark, as Windows PowerShell does, is read and keeps its settings.
