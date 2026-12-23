---
"@omega/cli": patch
---

Changed: on Windows, saved MCP logins, MCP secrets and plugin secrets are encrypted by Windows for your account. Where Windows does not do that, for example in a remote login with a key, they are saved as text, and only when no account but yours, SYSTEM and the Administrators can open the folder and the file. When neither holds, Omega saves nothing and says what to do, for `omega mcp login` before the browser opens. Files that Omega 1.9.2 saved are read and encrypted with the next save.

Fixed: on Windows, a file with saved credentials that Omega cannot read, because it is damaged, from another version or encrypted for another account, is kept instead of being replaced: a chat goes on, saving and logout are refused, and `omega mcp list` and `/mcp` say so. Omega 1.9.2 does not read the encrypted files: after going back to it, it keeps them and asks you to delete them and sign in again. Older versions cannot save MCP logins on Windows.

Fixed: on Windows, the list of pinned MCP tools is verified again at the next start.
