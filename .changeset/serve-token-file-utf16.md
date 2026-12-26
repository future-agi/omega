---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: `omega serve` says that a token file is saved as UTF-16, as `>` in Windows PowerShell writes it, and how to let `omega serve` write the file itself. Before, it only said that the file does not hold a token.
